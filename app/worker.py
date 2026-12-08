"""
Model worker. Runs inside a model's own Python environment and talks to the
main app over stdin/stdout using one JSON object per line.

    python worker.py chatterbox
    python worker.py f5

Request:  {"ref": "...wav", "text": "...", "out": "...wav", "ref_text": "", ...params}
Response: {"ok": true, "out": "...wav", "seconds": 12.3}  or  {"ok": false, "error": "..."}
"""
import json
import os
import re
import sys
import time
import traceback

# Keep a private handle on the real stdout for our protocol, and send
# everything else that libraries print to stderr (which goes to the log file).
_proto = os.fdopen(os.dup(sys.stdout.fileno()), "w", buffering=1)
sys.stdout = sys.stderr


def send(obj):
    _proto.write(json.dumps(obj) + "\n")
    _proto.flush()


def log(*a):
    print(time.strftime("[%H:%M:%S]"), *a, file=sys.stderr, flush=True)


def pick_device():
    import torch
    if torch.cuda.is_available():
        return "cuda"
    if torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def split_text(text, max_chars=250):
    """Split a script into sentence-sized chunks that Chatterbox handles well."""
    text = re.sub(r"\s+", " ", text.strip())
    sentences = re.split(r"(?<=[.!?…])\s+", text)
    chunks, cur = [], ""
    for s in sentences:
        if not s:
            continue
        # Break up very long sentences at commas/semicolons, then by words.
        pieces = [s]
        if len(s) > max_chars:
            pieces = re.split(r"(?<=[,;:])\s+", s)
        for p in pieces:
            while len(p) > max_chars:
                cut = p.rfind(" ", 0, max_chars)
                cut = cut if cut > 0 else max_chars
                if cur:
                    chunks.append(cur)
                    cur = ""
                chunks.append(p[:cut].strip())
                p = p[cut:].strip()
            if cur and len(cur) + 1 + len(p) > max_chars:
                chunks.append(cur)
                cur = p
            else:
                cur = f"{cur} {p}".strip()
    if cur:
        chunks.append(cur)
    return chunks


class ChatterboxEngine:
    def __init__(self):
        from chatterbox.tts import ChatterboxTTS
        self.device = pick_device()
        log("Loading Chatterbox on", self.device)
        self.model = ChatterboxTTS.from_pretrained(device=self.device)
        self.sr = self.model.sr
        self.cache = {}

    def _long_reference(self, path):
        """Average the speaker identity over minutes of audio instead of one short clip.

        Chatterbox normally takes its speaker embeddings from the first few seconds of the
        sample. Here both embeddings (the T3 voice encoder and the S3Gen x-vector) are
        averaged over 8-second windows of the whole reference, which gives a steadier
        timbre. The short prompt clip still drives accent and pacing.
        """
        import dataclasses
        import librosa
        import numpy as np
        import torch
        from chatterbox.models.s3tokenizer import S3_SR

        m = self.model
        wav, _ = librosa.load(path, sr=S3_SR)
        win = 8 * S3_SR
        chunks = [wav[i:i + win] for i in range(0, len(wav), win)]
        chunks = [c for c in chunks if len(c) > 3 * S3_SR and float(np.sqrt((c ** 2).mean())) > 0.01][:40]
        if len(chunks) < 2:
            return
        log(f"Long reference: averaging over {len(chunks)} windows")
        emb = m.ve.embeds_from_wavs(chunks, sample_rate=S3_SR).mean(axis=0)
        emb = emb / (np.linalg.norm(emb) + 1e-8)
        m.conds.t3 = dataclasses.replace(
            m.conds.t3, speaker_emb=torch.from_numpy(emb).float().unsqueeze(0).to(m.device))
        with torch.inference_mode():
            xs = [m.s3gen.speaker_encoder.inference(
                      torch.from_numpy(c).float().unsqueeze(0).to(m.device).to(dtype=m.s3gen.dtype)).reshape(1, -1)
                  for c in chunks[:16]]
        old = m.conds.gen["embedding"]
        m.conds.gen["embedding"] = torch.stack(xs).mean(0).to(device=old.device, dtype=old.dtype)

    def prepare(self, ref, ref_long, exaggeration):
        key = (ref, os.path.getmtime(ref), ref_long, os.path.getmtime(ref_long) if ref_long else 0)
        if key in self.cache:
            self.model.conds = self.cache[key]
            return
        self.model.prepare_conditionals(ref, exaggeration=exaggeration)
        if ref_long:
            try:
                self._long_reference(ref_long)
            except Exception:
                log("Long reference failed; using the short sample only")
                traceback.print_exc()
        self.cache = {key: self.model.conds}

    def run(self, req):
        import numpy as np
        import soundfile as sf

        exaggeration = float(req.get("exaggeration", 0.5))
        cfg_weight = float(req.get("cfg_weight", 0.5))
        temperature = float(req.get("temperature", 0.8))
        pause = float(req.get("pause", 0.25))

        ref_long = req.get("ref_long") or None
        if ref_long and not os.path.exists(ref_long):
            ref_long = None
        self.prepare(req["ref"], ref_long, exaggeration)
        chunks = split_text(req["text"])
        gap = np.zeros(int(self.sr * pause), dtype=np.float32)
        parts = []
        for i, chunk in enumerate(chunks, 1):
            log(f"Chunk {i}/{len(chunks)}: {chunk[:60]}")
            send({"progress": i / len(chunks), "msg": f"Reading part {i} of {len(chunks)}"})
            wav = self.model.generate(
                chunk,
                exaggeration=exaggeration,
                cfg_weight=cfg_weight,
                temperature=temperature,
            )
            parts.append(wav.squeeze(0).cpu().numpy().astype(np.float32))
            if i < len(chunks):
                parts.append(gap)
        audio = np.concatenate(parts) if parts else np.zeros(1, dtype=np.float32)
        sf.write(req["out"], audio, self.sr)
        return len(audio) / self.sr


class F5Engine:
    def __init__(self):
        from f5_tts.api import F5TTS
        self.device = pick_device()
        log("Loading F5-TTS on", self.device)
        self.model = F5TTS(device=self.device)

    def run(self, req):
        import soundfile as sf

        wav, sr, _ = self.model.infer(
            ref_file=req["ref"],
            ref_text=req.get("ref_text", "") or "",
            gen_text=re.sub(r"\s+", " ", req["text"].strip()),
            speed=float(req.get("speed", 1.0)),
            nfe_step=int(req.get("nfe_step", 32)),
            cross_fade_duration=0.15,
            show_info=log,
            progress=None,
        )
        sf.write(req["out"], wav, sr)
        return len(wav) / sr


class DummyEngine:
    """Used only for testing the app without downloading models."""

    def __init__(self):
        self.sr = 24000

    def run(self, req):
        import numpy as np
        import soundfile as sf
        chunks = split_text(req["text"])
        for i in range(len(chunks)):
            send({"progress": (i + 1) / len(chunks), "msg": f"Reading part {i+1} of {len(chunks)}"})
        t = np.linspace(0, 1.0, self.sr, endpoint=False)
        sf.write(req["out"], (0.1 * np.sin(2 * np.pi * 220 * t)).astype("float32"), self.sr)
        return 1.0


ENGINES = {"chatterbox": ChatterboxEngine, "f5": F5Engine, "dummy": DummyEngine}


def main():
    name = sys.argv[1]
    try:
        engine = ENGINES[name]()
    except Exception as e:
        traceback.print_exc()
        send({"ready": False, "error": f"{type(e).__name__}: {e}"})
        return
    send({"ready": True})
    log("Ready.")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            t0 = time.time()
            seconds = engine.run(req)
            log(f"Done in {time.time() - t0:.1f}s -> {req['out']}")
            send({"ok": True, "out": req["out"], "seconds": seconds})
        except Exception as e:
            traceback.print_exc()
            send({"ok": False, "error": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    main()
