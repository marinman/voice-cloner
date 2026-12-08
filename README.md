# Voice Cloner

A Mac app that clones a voice from a short recording and reads your scripts in that voice. Everything runs on your Mac; no audio leaves the machine.

Paste a link (YouTube, Vimeo, TikTok, podcast pages and [anything else yt-dlp supports](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md)) or drop in an audio or video file. In the editor, zoom into the waveform, play it back, and cut out pieces of one person talking, up to 5 minutes in total. Star the most natural piece: the models copy its accent and pacing, while all the pieces together set the tone of the voice. Save that as a voice. Then paste a script, pick a model, and generate. Each take is saved as an MP3 and a WAV in `outputs/`.

## Models

| Model | Good at | License of the weights |
|---|---|---|
| [Chatterbox](https://github.com/resemble-ai/chatterbox) (Resemble AI) | Fast, adjustable expressiveness and pace, steady on long scripts | MIT |
| [F5-TTS](https://github.com/SWivid/F5-TTS) | Closest match to the original voice and accent | CC BY-NC 4.0 (non-commercial) |

Both models clone from a short clip (about 10 seconds), the starred piece. For Chatterbox, the app also averages the speaker embeddings over every piece you added, which keeps the tone of the voice steadier than one clip alone. F5-TTS uses the starred piece and its transcript, written by you or by Whisper.

Each model runs in its own Python environment, because their dependencies conflict. The app starts a model the first time you use it and keeps it loaded.

## Requirements

- Apple Silicon Mac (M1 or newer)
- About 8 GB of free disk space for the environments and model weights

Setup installs [uv](https://github.com/astral-sh/uv), Python 3.11, PyTorch and both models into this folder. FFmpeg comes from the `imageio-ffmpeg` package, so Homebrew isn't needed.

## Install

```bash
git clone https://github.com/<you>/voice-cloner.git
cd voice-cloner
bash Setup.command        # 10 to 30 minutes the first time
bash "Build App.command"  # builds Voice Cloner.app (downloads Node.js if you don't have it)
open "Voice Cloner.app"
```

To use it in a browser instead of the app: `bash "Start Voice Cloner.command"`.

## Layout

```
app/server.py     FastAPI backend: uploads, link downloads, waveform data, voices, generation jobs, takes
app/worker.py     Runs one model in its own environment; talks JSON over stdin/stdout
app/ui/           The interface (plain HTML, CSS and JavaScript)
app/lock-*.txt    Pinned dependencies for the app, Chatterbox and F5-TTS environments
electron/         The Mac app wrapper; starts the backend and opens the UI
voices/           Saved voices (not in git)
outputs/          Generated takes (not in git)
```

## Editor shortcuts

| Key | Action |
|---|---|
| Space | Play / pause from the playhead |
| Drag | Select a stretch |
| Click | Move the playhead |
| A | Add the selection as a piece |
| ★ on a piece | Make it the main piece |
| Z | Zoom to the selection |
| + / − or scroll | Zoom in / out |
| ← / → | Move the playhead 1 s (Shift: 5 s) |
| Esc | Clear the selection, then close |

## Notes

- Sample quality decides output quality. A clean voice memo beats audio pulled from a noisy video.
- If a model fails, check `logs/chatterbox.log` or `logs/f5.log`, or use **File > Open Logs Folder** in the app.
- Only clone voices you have permission to use.
