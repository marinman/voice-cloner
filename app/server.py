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
MAX_SAMPLE = 12.0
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


@app.post("/api/source")
async def upload_source(file: UploadFile = File(...)):
    sid = uuid.uuid4().hex[:10]
    ext = Path(file.filename or "x").suffix[:8]
    raw = TMP / f"upload_{sid}{ext}"
    with open(raw, "wb") as f:
        shutil.copyfileobj(file.file, f)
    wav = TMP / f"source_{sid}.wav"
    try:
        ffmpeg("-i", str(raw), "-vn", "-ac", "1", "-ar", "24000", str(wav))
    except ApiError:
        raise ApiError("That file has no audio track I can read.")
    finally:
        raw.unlink(missing_ok=True)
    stem = Path(file.filename or "voice").stem
    return {"id": sid, "duration": round(duration(wav), 2), "url": file_url(wav),
            "peaks": peaks(wav, 800), "name": slug(stem.replace("_", " ").replace("-", " "))[:40]}


class SaveVoice(BaseModel):
    source_id: str
    start: float
    end: float
    name: str
    clean: bool = False
    transcript: str = ""


@app.post("/api/voices")
def save_voice(body: SaveVoice):
    src = TMP / f"source_{re.sub(r'[^a-f0-9]', '', body.source_id)}.wav"
    if not src.exists():
        raise ApiError("The uploaded file expired. Drop it in again.")
    name = slug(body.name)
    if not name:
        raise ApiError("Give the voice a name.")
    start, end = max(0.0, body.start), body.end
    end = min(end, start + MAX_SAMPLE)
    if end - start < 2:
        raise ApiError("Select at least 2 seconds.")
    filters = ["highpass=f=70"] + (["afftdn=nf=-25"] if body.clean else []) + ["loudnorm=I=-18:TP=-1.5:LRA=11"]
    d = VOICES / name
    d.mkdir(exist_ok=True)
    ffmpeg("-ss", f"{start:.3f}", "-to", f"{end:.3f}", "-i", str(src),
           "-af", ",".join(filters), "-ac", "1", "-ar", "24000", str(d / "sample.wav"))
    (d / "peaks.json").unlink(missing_ok=True)
    (d / "meta.json").write_text(json.dumps({
        "name": name, "transcript": body.transcript.strip(),
        "created": time.strftime("%Y-%m-%d %H:%M"),
        "length": round(duration(d / "sample.wav"), 1),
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

    def run():
        try:
            meta = json.loads((voice_dir / "meta.json").read_text()) if (voice_dir / "meta.json").exists() else {}
            stamp = time.strftime("%Y%m%d-%H%M%S")
            base = f"{stamp} {voice_dir.name} ({body.model})"
            wav = OUTPUTS / f"{base}.wav"
            res = WORKERS[body.model].run({
                "ref": str(voice_dir / "sample.wav"), "text": script, "out": str(wav),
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
                "settings": body.model_dump(exclude={"script", "voice", "model"}),
            }
            (OUTPUTS / f"{base}.json").write_text(json.dumps(take, indent=2))
            JOBS[jid].update(state="done", progress=1.0, msg="Done", take=take_info(OUTPUTS / f"{base}.json"))
        except ApiError as e:
            JOBS[jid].update(state="error", msg=e.msg)
        except Exception as e:  # noqa
            JOBS[jid].update(state="error", msg=f"{type(e).__name__}: {e}")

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
