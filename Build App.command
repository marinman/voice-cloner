#!/bin/bash
# Builds "Voice Cloner.app" from the electron/ folder. Run once (or after updates).
cd "$(dirname "$0")" || exit 1
set -e
ROOT="$PWD"
echo ""
echo "=== Building Voice Cloner.app ==="

# Node.js: use the system one if it's recent, otherwise download a private copy.
NODE_DIR="$ROOT/.venvs/node"
if command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ]; then
  echo "-> Using your Node.js $(node -v)"
else
  if [ ! -x "$NODE_DIR/bin/node" ]; then
    echo "-> Downloading Node.js (private copy, ~50 MB)…"
    BASE="https://nodejs.org/dist/latest-v22.x"
    FILE=$(curl -fsSL "$BASE/SHASUMS256.txt" | awk '/darwin-arm64.tar.gz/ {print $2}')
    mkdir -p "$NODE_DIR"
    curl -fL# "$BASE/$FILE" | tar -xz -C "$NODE_DIR" --strip-components=1
  fi
  export PATH="$NODE_DIR/bin:$PATH"
  echo "-> Using Node.js $(node -v)"
fi

cd "$ROOT/electron"
echo "-> Installing Electron…"
npm install --no-audit --no-fund --loglevel=error

echo "-> Making the icon…"
rm -rf icon.iconset && mkdir icon.iconset
for s in 16 32 128 256 512; do
  sips -z $s $s icon.png --out icon.iconset/icon_${s}x${s}.png >/dev/null
  d=$((s*2)); sips -z $d $d icon.png --out icon.iconset/icon_${s}x${s}@2x.png >/dev/null
done
iconutil -c icns icon.iconset -o icon.icns
rm -rf icon.iconset

echo "-> Packaging…"
npx --no-install electron-packager . "Voice Cloner" \
  --platform=darwin --arch=arm64 --icon=icon.icns --out=dist --overwrite \
  --app-bundle-id=local.voicecloner.app --ignore='^/dist' --ignore='\.icns$' --ignore='\.command$'

rm -rf "$ROOT/Voice Cloner.app"
ditto "dist/Voice Cloner-darwin-arm64/Voice Cloner.app" "$ROOT/Voice Cloner.app"
rm -rf dist

echo "-> Signing for this Mac…"
xattr -cr "$ROOT/Voice Cloner.app" 2>/dev/null || true
codesign --force --deep --sign - "$ROOT/Voice Cloner.app"

echo ""
echo "=== Done! 'Voice Cloner.app' is in your voice cloner folder. ==="
echo "Drag it to your Dock (keep the app in this folder, or it will ask you where the folder is)."
open -R "$ROOT/Voice Cloner.app"
