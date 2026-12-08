#!/bin/bash
# One-time setup for Voice Cloner. Double-click this file (or run: bash Setup.command).
cd "$(dirname "$0")" || exit 1
set -e

echo ""
echo "=== Voice Cloner setup ==="
echo "This installs everything into this folder (about 6–8 GB once models download)."
echo ""

if [ "$(uname -s)" != "Darwin" ] || [ "$(uname -m)" != "arm64" ]; then
  echo "This setup is for Apple Silicon Macs (M1/M2/M3/M4/M5)."
  exit 1
fi

export PATH="$HOME/.local/bin:$PATH"
if ! command -v uv >/dev/null 2>&1; then
  echo "-> Installing uv (Python package manager)…"
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="$HOME/.local/bin:$PATH"
fi

mkdir -p .venvs
for env in app chatterbox f5; do
  echo ""
  echo "-> Setting up the '$env' environment…"
  [ -x ".venvs/$env/bin/python" ] || uv venv --python 3.11 ".venvs/$env"
  uv pip install --python ".venvs/$env/bin/python" -r "app/lock-$env.txt"
done

# Sites change often; always grab the newest link downloader.
echo "-> Updating the link downloader…"
uv pip install --python ".venvs/app/bin/python" -U -q "yt-dlp[default]" deno

# ffmpeg for the models, without needing Homebrew
mkdir -p .venvs/bin
FF=$(.venvs/app/bin/python -c "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())")
ln -sf "$FF" .venvs/bin/ffmpeg

echo ""
echo "-> Downloading the voice models (first time only, a few GB)…"
mkdir -p logs
export PATH="$PWD/.venvs/bin:$PATH" PYTORCH_ENABLE_MPS_FALLBACK=1
for m in chatterbox f5; do
  echo "   $m…"
  if .venvs/$m/bin/python app/worker.py $m < /dev/null 2>>"logs/$m.log" | grep -q '"ready": true'; then
    echo "   $m ready."
  else
    echo "   $m had a problem — see logs/$m.log"
  fi
done

chmod +x "Start Voice Cloner.command" 2>/dev/null || true
echo ""
echo "=== All set. Double-click 'Start Voice Cloner.command' to open the app. ==="
