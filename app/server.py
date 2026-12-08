"""
Voice Cloner backend: a small local HTTP API plus the web UI in app/ui/.
Models run in their own environments via worker.py (see Worker below).
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

import imageio_ffmpeg
import numpy as np
import soundfile as sf
import uvicorn
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
VOICES = ROOT / "voices"
OUTPUTS = ROOT / "outputs"
LOGS = ROOT / "logs"
VENVS = ROOT / ".venvs"
TMP = ROOT / ".tmp"
for d in (VOICES, OUTPUTS, LOGS, TMP):
    d.mkdir(exist_ok=True)

FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
# yt-dlp looks for deno (installed in this environment) on PATH
os.environ["PATH"] = str(Path(sys.executable).parent) + os.pathsep + os.environ.get("PATH", "")
PROMPT_MAX = 11.0      # the clip the models imitate (accent, pacing); both models use ~10-12 s
REFERENCE_MAX = 300.0  # all pieces together, used to average the speaker identity
MODELS = {"chatterbox": "Chatterbox", "f5": "F5-TTS"}
if os.environ.get("VC_DUMMY"):
    MODELS["dummy"] = "Test"


class ApiError(Exception):
    def __init__(self, msg, code=400):
        self.msg, self.code = msg, code


# ------------------------------------------------------------------ helpers

def ffmpeg(*args):
    r = subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y", *args],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise ApiError(f"ffmpeg: {r.stderr.strip()[-300:]}")


def duration(path):
    info = sf.info(str(path))
    return info.frames / info.samplerate


def peaks(path, n=600):
    data, _ = sf.read(str(path), dtype="float32", always_2d=True)
    mono = np.abs(data.mean(axis=1))
    if len(mono) == 0:
        return [0.0] * n
    edges = np.linspace(0, len(mono), n + 1).astype(int)
    out = [float(mono[a:b].max()) if b > a else 0.0 for a, b in zip(edges[:-1], edges[1:])]
    top = max(out) or 1.0
    return [round(v / top, 3) for v in out]


def slug(name):
    s = re.sub(r"[^A-Za-z0-9 _'.-]+", "", name or "").strip()
    return re.sub(r"\s+", " ", s)[:60]


def file_url(path: Path):
    rel = Path(path).resolve().relative_to(ROOT)
    return "/files/" + "/".join(rel.parts)


def voice_info(d: Path):
    meta = {}
    if (d / "meta.json").exists():
        meta = json.loads((d / "meta.json").read_text())
    sample = d / "sample.wav"
    if not (d / "peaks.json").exists():
        (d / "peaks.json").write_text(json.dumps(peaks(sample, 160)))
    return {
        "name": d.name,
        "length": meta.get("length") or round(duration(sample), 1),
        "reference_length": meta.get("reference_length"),
        "created": meta.get("created", ""),
        "transcript": meta.get("transcript", ""),
        "sample": file_url(sample),
        "peaks": json.loads((d / "peaks.json").read_text()),
    }


def list_voices():
    dirs = [p for p in VOICES.iterdir() if (p / "sample.wav").exists()]
    dirs.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    return [voice_info(d) for d in dirs]


def take_info(meta_path: Path):
    m = json.loads(meta_path.read_text())
    wav = OUTPUTS / m["wav"]
    if not wav.exists():
        return None
    mp3 = OUTPUTS / m["mp3"]
    return {**m, "id": meta_path.stem,
            "wav_url": file_url(wav),
            "mp3_url": file_url(mp3) if mp3.exists() else None}


# ------------------------------------------------------------------ model workers

class Worker:
    def __init__(self, key):
        self.key = key
        self.proc = None
        self.lock = threading.Lock()
        self.log_path = LOGS / f"{key}.log"
        self.state = "idle"  # idle | loading | ready

    def _python(self):
        env_name = "app" if self.key == "dummy" else self.key
        py = VENVS / env_name / "bin" / "python"
        if not py.exists():
            raise ApiError(f"{MODELS[self.key]} isn't installed. Run setup again (File menu).")
        return str(py)

    def tail(self, n=12):
        try:
            return "\n".join(self.log_path.read_text(errors="ignore").splitlines()[-n:])
        except Exception:
            return ""

    def _start(self, report):
        env = dict(os.environ)
        env["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"
        env["TOKENIZERS_PARALLELISM"] = "false"
        env["PATH"] = str(VENVS / "bin") + os.pathsep + env.get("PATH", "")
        logf = open(self.log_path, "a")
        logf.write(f"\n===== starting {self.key} {time.ctime()} =====\n")
        logf.flush()
        self.state = "loading"
        self.proc = subprocess.Popen(
            [self._python(), str(HERE / "worker.py"), self.key],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=logf,
            text=True, bufsize=1, env=env, cwd=str(ROOT),
        )
        report(0.03, f"Loading {MODELS[self.key]}")
        msg = self._read()
        if not msg.get("ready"):
            self.stop()
            raise ApiError(f"{MODELS[self.key]} failed to load: {msg.get('error', '')}")
        self.state = "ready"

    def _read(self):
        line = self.proc.stdout.readline()
        if not line:
            code = self.proc.poll()
            self.proc = None
            self.state = "idle"
            raise ApiError(f"{MODELS[self.key]} stopped (exit {code}). Last log lines:\n{self.tail()}")
        return json.loads(line)

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
        self.proc = None
        self.state = "idle"

    def run(self, req, report):
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                self._start(report)
            self.proc.stdin.write(json.dumps(req) + "\n")
            self.proc.stdin.flush()
            report(0.08, "Generating")
            while True:
                msg = self._read()
                if "progress" in msg:
                    report(0.08 + 0.88 * msg["progress"], msg.get("msg", "Generating"))
                    continue
                if not msg.get("ok"):
                    raise ApiError(f"Generation failed: {msg.get('error')}")
                return msg


WORKERS = {k: Worker(k) for k in MODELS}
JOBS = {}


# ------------------------------------------------------------------ API

app = FastAPI()


@app.exception_handler(ApiError)
async def _api_error(_req, exc: ApiError):
    return JSONResponse({"error": exc.msg}, status_code=exc.code)


@app.get("/api/status")
def status():
    return {"models": [{"id": k, "name": v, "state": WORKERS[k].state} for k, v in MODELS.items()],
            "root": str(ROOT)}


# ------------------------------------------------------------------ sources (files to cut voices from)

SR = 24000
ENV_RATE = 200  # envelope points per second, used for zoomed-out waveforms


def src_path(sid):
    return TMP / f"source_{re.sub(r'[^a-f0-9]', '', sid)}.wav"


def make_source(raw: Path, name: str):
    """Convert any audio/video file to a mono WAV and precompute its envelope."""
    sid = uuid.uuid4().hex[:10]
    wav = src_path(sid)
    try:
        ffmpeg("-i", str(raw), "-vn", "-ac", "1", "-ar", str(SR), str(wav))
    except ApiError:
        raise ApiError("That file has no audio track I can read.")
    hop = SR // ENV_RATE
    env = []
    for block in sf.blocks(str(wav), blocksize=hop * 4096, dtype="float32"):
        a = np.abs(block if block.ndim == 1 else block.mean(axis=1))
        pad = (-len(a)) % hop
        if pad:
            a = np.concatenate([a, np.zeros(pad, dtype=np.float32)])
        env.append(a.reshape(-1, hop).max(axis=1))
    env = np.concatenate(env) if env else np.zeros(1, dtype=np.float32)
    np.save(TMP / f"source_{sid}.npy", env.astype(np.float16))
    dur = duration(wav)
    return {"id": sid, "duration": round(dur, 3), "url": file_url(wav),
            "overview": peaks_for(sid, 0, dur, 1600)["peaks"],
            "max": float(env.max() or 1.0),
            "name": slug(name.replace("_", " ").replace("-", " "))[:40]}


def peaks_for(sid, start, end, n):
    wav = src_path(sid)
    if not wav.exists():
        raise ApiError("That source expired. Load the file again.", 404)
    env = np.load(TMP / f"source_{sid}.npy").astype(np.float32)
    dur = len(env) / ENV_RATE
    start, end = max(0.0, start), min(end, dur)
    n = max(10, min(int(n), 4000))
    if end <= start:
        return {"peaks": [0.0] * n}
    if (end - start) * ENV_RATE >= n:
        seg = env[int(start * ENV_RATE):max(int(start * ENV_RATE) + 1, int(end * ENV_RATE))]
    else:  # zoomed in further than the envelope: read raw samples
        seg, _ = sf.read(str(wav), start=int(start * SR), stop=int(end * SR), dtype="float32")
        seg = np.abs(seg)
    edges = np.linspace(0, len(seg), n + 1).astype(int)
    out = [float(seg[a:b].max()) if b > a else float(seg[min(a, len(seg) - 1)]) for a, b in zip(edges[:-1], edges[1:])]
    top = float(env.max()) or 1.0
    return {"peaks": [round(min(1.0, v / top), 3) for v in out]}


def cleanup_tmp(max_age_h=24):
    now = time.time()
    for f in TMP.iterdir():
        if now - f.stat().st_mtime > max_age_h * 3600:
            f.unlink(missing_ok=True)


@app.post("/api/source")
def upload_source(file: UploadFile = File(...)):
    raw = TMP / f"upload_{uuid.uuid4().hex[:8]}{Path(file.filename or 'x').suffix[:8]}"
    with open(raw, "wb") as f:
        shutil.copyfileobj(file.file, f)
    try:
        return make_source(raw, Path(file.filename or "voice").stem)
    finally:
        raw.unlink(missing_ok=True)


class SourcePath(BaseModel):
    path: str


@app.post("/api/source_path")
def source_from_path(body: SourcePath):
    """Read a file straight from disk (the Mac app passes the dropped file's path), no upload."""
    p = Path(body.path).expanduser()
    if not p.is_file():
        raise ApiError("Couldn't find that file.")
    jid = uuid.uuid4().hex[:10]
    JOBS[jid] = {"state": "running", "progress": 0.3, "msg": f"Reading {p.name}", "started": time.time()}

    def run():
        try:
            JOBS[jid].update(source=make_source(p, p.stem), state="done", progress=1.0, msg="Done")
        except ApiError as e:
            JOBS[jid].update(state="error", msg=e.msg)
        except Exception as e:  # noqa
            JOBS[jid].update(state="error", msg=f"{type(e).__name__}: {e}")

    threading.Thread(target=run, daemon=True).start()
    return {"job": jid}


class SourceUrl(BaseModel):
    url: str


@app.post("/api/source_url")
def source_from_url(body: SourceUrl):
    url = body.url.strip()
    if not re.match(r"^https?://", url):
        raise ApiError("That doesn't look like a link. It should start with http:// or https://")
    jid = uuid.uuid4().hex[:10]
    JOBS[jid] = {"state": "running", "progress": 0.0, "msg": "Connecting", "started": time.time()}

    def run():
        try:
            import yt_dlp
        except ImportError:
            JOBS[jid].update(state="error", msg="The link downloader isn't installed. Run setup again (File > Run Setup Again).")
            return
        tag = uuid.uuid4().hex[:8]

        def hook(d):
            if d.get("status") == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                frac = (d.get("downloaded_bytes", 0) / total) if total else 0
                mb = d.get("downloaded_bytes", 0) / 1e6
                JOBS[jid].update(progress=round(0.9 * frac, 3),
                                 msg=f"Downloading {mb:.1f} MB" + (f" of {total / 1e6:.0f} MB" if total else ""))
            elif d.get("status") == "finished":
                JOBS[jid].update(progress=0.9, msg="Converting")

        opts = {
            "format": "bestaudio/best", "noplaylist": True, "quiet": True, "no_warnings": True,
            "outtmpl": str(TMP / f"dl_{tag}.%(ext)s"), "progress_hooks": [hook],
            "ffmpeg_location": FFMPEG, "socket_timeout": 30,
        }
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=True)
            files = sorted(TMP.glob(f"dl_{tag}.*"))
            if not files:
                raise ApiError("The download finished but no file showed up.")
            try:
                src = make_source(files[0], info.get("title") or "voice")
            finally:
                for f in files:
                    f.unlink(missing_ok=True)
            src["title"] = info.get("title")
            JOBS[jid].update(state="done", progress=1.0, msg="Done", source=src)
        except ApiError as e:
            JOBS[jid].update(state="error", msg=e.msg)
        except Exception as e:  # noqa
            msg = re.sub(r"\x1b\[[0-9;]*m", "", str(e)).replace("ERROR: ", "")
            JOBS[jid].update(state="error", msg=f"Couldn't download that link. {msg[:300]}")

    threading.Thread(target=run, daemon=True).start()
    return {"job": jid}


@app.get("/api/source/{sid}/peaks")
def source_peaks(sid: str, start: float, end: float, n: int = 800):
    return peaks_for(sid, start, end, n)


class Clip(BaseModel):
    source_id: str
    segments: list[list[float]]
    clean: bool = False


def build_clip(body: Clip, out: Path, cap: float = REFERENCE_MAX):
    """Join the selected pieces (with a short pause between) and clean up the level."""
    wav = src_path(body.source_id)
    if not wav.exists():
        raise ApiError("That source expired. Load the file again.")
    segs = [(max(0.0, a), b) for a, b in body.segments if b - a >= 0.2]
    if not segs:
        raise ApiError("Select some audio first.")
    gap = np.zeros(int(SR * 0.25), dtype=np.float32)
    parts, total = [], 0.0
    for a, b in segs:
        b = min(b, a + (cap - total))
        if b - a < 0.2:
            break
        data, _ = sf.read(str(wav), start=int(a * SR), stop=int(b * SR), dtype="float32")
        if parts:
            parts.append(gap)
        parts.append(data)
        total += b - a
    if total < 2:
        raise ApiError("Use at least 2 seconds of speech.")
    if not parts:
        raise ApiError("Select some audio first.")
    raw = TMP / f"clipraw_{uuid.uuid4().hex[:8]}.wav"
    sf.write(str(raw), np.concatenate(parts), SR)
    filters = ["highpass=f=70"] + (["afftdn=nf=-25"] if body.clean else []) + ["loudnorm=I=-18:TP=-1.5:LRA=11"]
    try:
        ffmpeg("-i", str(raw), "-af", ",".join(filters), "-ac", "1", "-ar", str(SR), str(out))
    finally:
        raw.unlink(missing_ok=True)
    return round(duration(out), 2)


def main_segment(segs, main):
    """The piece the models imitate: the starred one, else the longest, capped at PROMPT_MAX."""
    segs = [s for s in segs if s[1] - s[0] >= 0.2]
    if not segs:
        raise ApiError("Select some audio first.")
    if main is None or not (0 <= main < len(segs)):
        main = max(range(len(segs)), key=lambda i: segs[i][1] - segs[i][0])
    a, b = segs[main]
    return [[a, min(b, a + PROMPT_MAX)]]


class Preview(Clip):
    main: int | None = None


@app.post("/api/preview")
def preview(body: Preview):
    out = TMP / f"preview_{uuid.uuid4().hex[:8]}.wav"
    clip = Clip(source_id=body.source_id, segments=main_segment(body.segments, body.main), clean=body.clean)
    secs = build_clip(clip, out, PROMPT_MAX)
    return {"url": file_url(out), "duration": secs}


class SaveVoice(Clip):
    name: str
    transcript: str = ""
    main: int | None = None


@app.post("/api/voices")
def save_voice(body: SaveVoice):
    name = slug(body.name)
    if not name:
        raise ApiError("Give the voice a name.")
    d = VOICES / name
    d.mkdir(exist_ok=True)
    # sample.wav: the main piece (what the models imitate)
    prompt = Clip(source_id=body.source_id, segments=main_segment(body.segments, body.main), clean=body.clean)
    tmp_prompt = TMP / f"save_{uuid.uuid4().hex[:8]}.wav"
    build_clip(prompt, tmp_prompt, PROMPT_MAX)
    # reference.wav: every piece, used to average the speaker identity
    total = sum(b - a for a, b in body.segments)
    tmp_ref = None
    if total > duration(tmp_prompt) + 3:
        tmp_ref = TMP / f"saveref_{uuid.uuid4().hex[:8]}.wav"
        build_clip(body, tmp_ref, REFERENCE_MAX)
    shutil.move(str(tmp_prompt), d / "sample.wav")
    (d / "reference.wav").unlink(missing_ok=True)
    if tmp_ref:
        shutil.move(str(tmp_ref), d / "reference.wav")
    (d / "peaks.json").unlink(missing_ok=True)
    (d / "meta.json").write_text(json.dumps({
        "name": name, "transcript": body.transcript.strip(),
        "created": time.strftime("%Y-%m-%d %H:%M"),
        "length": round(duration(d / "sample.wav"), 1),
        "reference_length": round(duration(d / "reference.wav"), 1) if tmp_ref else None,
    }, indent=2))
    return voice_info(d)


@app.get("/api/voices")
def get_voices():
    return list_voices()


@app.delete("/api/voices/{name}")
def delete_voice(name: str):
    d = VOICES / slug(name)
    if d.exists() and d.parent == VOICES:
        shutil.rmtree(d)
    return {"ok": True}


class Generate(BaseModel):
    voice: str
    model: str
    script: str
    exaggeration: float = 0.5
    cfg_weight: float = 0.5
    temperature: float = 0.8
    speed: float = 1.0
    takes: int = 1


@app.post("/api/generate")
def generate(body: Generate):
    if body.model not in WORKERS:
        raise ApiError("Unknown model.")
    voice_dir = VOICES / slug(body.voice)
    if not (voice_dir / "sample.wav").exists():
        raise ApiError("Pick a voice first.")
    script = body.script.strip()
    if not script:
        raise ApiError("The script is empty.")
    jid = uuid.uuid4().hex[:10]
    JOBS[jid] = {"state": "running", "progress": 0.0, "msg": "Queued", "started": time.time()}

    def report(p, msg):
        JOBS[jid].update(progress=round(p, 3), msg=msg)

    n = max(1, min(3, body.takes))

    def run():
        try:
            meta = json.loads((voice_dir / "meta.json").read_text()) if (voice_dir / "meta.json").exists() else {}
            ref_long = voice_dir / "reference.wav"
            results = []
            for i in range(n):
                label = f" take {i + 1} of {n}" if n > 1 else ""
                stamp = time.strftime("%Y%m%d-%H%M%S")
                base = f"{stamp} {voice_dir.name} ({body.model}){'' if n == 1 else f' {i + 1}'}"

                def sub(p, msg, i=i, label=label):
                    report((i + p) / n, f"{msg}{label}" if msg.startswith(("Generating", "Reading")) else msg)

                results.append(make_take(voice_dir, meta, ref_long, base, sub, i, n))
            JOBS[jid].update(state="done", progress=1.0, msg="Done", takes=results, take=results[0])
        except ApiError as e:
            JOBS[jid].update(state="error", msg=e.msg)
        except Exception as e:  # noqa
            JOBS[jid].update(state="error", msg=f"{type(e).__name__}: {e}")

    def make_take(voice_dir, meta, ref_long, base, report, i, n):
            wav = OUTPUTS / f"{base}.wav"
            res = WORKERS[body.model].run({
                "ref": str(voice_dir / "sample.wav"), "text": script, "out": str(wav),
                "ref_long": str(ref_long) if ref_long.exists() else "",
                "ref_text": meta.get("transcript", ""),
                "exaggeration": body.exaggeration, "cfg_weight": body.cfg_weight,
                "temperature": body.temperature, "speed": body.speed,
            }, report)
            report(0.98, "Saving")
            ffmpeg("-i", str(wav), "-codec:a", "libmp3lame", "-q:a", "2", str(OUTPUTS / f"{base}.mp3"))
            take = {
                "voice": voice_dir.name, "model": body.model, "model_name": MODELS[body.model],
                "script": script, "seconds": round(res["seconds"], 1),
                "created": time.strftime("%Y-%m-%d %H:%M"),
                "render_time": round(time.time() - JOBS[jid]["started"], 1),
                "wav": wav.name, "mp3": f"{base}.mp3",
                "peaks": peaks(wav, 300),
                "settings": body.model_dump(exclude={"script", "voice", "model", "takes"}),
                "variant": f"{i + 1} of {n}" if n > 1 else None,
            }
            (OUTPUTS / f"{base}.json").write_text(json.dumps(take, indent=2))
            return take_info(OUTPUTS / f"{base}.json")

    threading.Thread(target=run, daemon=True).start()
    return {"job": jid}


@app.get("/api/jobs/{jid}")
def job(jid: str):
    if jid not in JOBS:
        raise ApiError("Unknown job", 404)
    j = dict(JOBS[jid])
    j["elapsed"] = round(time.time() - j.pop("started"), 1)
    return j


@app.get("/api/takes")
def takes(limit: int = 60):
    metas = sorted(OUTPUTS.glob("*.json"), reverse=True)[:limit]
    return [t for t in (take_info(m) for m in metas) if t]


@app.delete("/api/takes/{tid}")
def delete_take(tid: str):
    m = OUTPUTS / f"{tid}.json"
    if m.exists() and m.parent == OUTPUTS:
        info = json.loads(m.read_text())
        for k in ("wav", "mp3"):
            (OUTPUTS / info[k]).unlink(missing_ok=True)
        (OUTPUTS / f"{tid}.txt").unlink(missing_ok=True)
        m.unlink()
    return {"ok": True}


class Reveal(BaseModel):
    path: str


@app.post("/api/reveal")
def reveal(body: Reveal):
    rel = body.path.removeprefix("/files/")
    p = (ROOT / rel).resolve()
    if ROOT not in p.parents and p != ROOT:
        raise ApiError("Bad path")
    if sys.platform == "darwin":
        subprocess.Popen(["open", "-R", str(p)] if p.is_file() else ["open", str(p)])
    return {"ok": True}


@app.get("/files/{path:path}")
def files(path: str):
    p = (ROOT / path).resolve()
    if not any(base in p.parents for base in (VOICES.resolve(), OUTPUTS.resolve(), TMP.resolve())) or not p.is_file():
        raise HTTPException(404)
    return FileResponse(p)


app.mount("/", StaticFiles(directory=HERE / "ui", html=True), name="ui")


# ------------------------------------------------------------------ main

def free_port(start):
    for p in range(start, start + 50):
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", p))
                return p
            except OSError:
                continue
    raise SystemExit("No free port found")


if __name__ == "__main__":
    try:
        cleanup_tmp()
    except Exception:
        pass
    port = free_port(int(os.environ.get("VC_PORT", "7861")))
    url = f"http://127.0.0.1:{port}"
    print(f"VC_URL {url}", flush=True)
    if not os.environ.get("VC_NO_BROWSER"):
        threading.Timer(1.2, lambda: __import__("webbrowser").open(url)).start()
    try:
        uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
    finally:
        for w in WORKERS.values():
            w.stop()
