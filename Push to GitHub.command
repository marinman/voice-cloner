#!/bin/bash
# Puts this folder on GitHub as a private repo. Usage: bash "Push to GitHub.command" [repo-name]
cd "$(dirname "$0")" || exit 1
set -e
REPO="${1:-voice-cloner}"

if ! command -v git >/dev/null 2>&1; then
  echo "Git isn't installed. Run:  xcode-select --install   then try again."
  exit 1
fi

# GitHub CLI: use yours, or download a private copy into .venvs/gh
if command -v gh >/dev/null 2>&1; then
  GH="$(command -v gh)"
else
  GH="$PWD/.venvs/gh/bin/gh"
  if [ ! -x "$GH" ]; then
    echo "-> Downloading the GitHub CLI…"
    URL=$(curl -fsSL https://api.github.com/repos/cli/cli/releases/latest | grep -o 'https://[^"]*macOS_arm64\.zip' | head -1)
    TMPD=$(mktemp -d)
    curl -fsSL "$URL" -o "$TMPD/gh.zip"
    unzip -q "$TMPD/gh.zip" -d "$TMPD"
    mkdir -p .venvs/gh/bin
    cp "$TMPD"/gh_*/bin/gh .venvs/gh/bin/gh
    rm -rf "$TMPD"
  fi
fi

if ! "$GH" auth status >/dev/null 2>&1; then
  echo "-> Sign in to GitHub (a browser window will open)…"
  "$GH" auth login --hostname github.com --git-protocol https --web
fi
"$GH" auth setup-git

[ -d .git ] || git init -q -b main
if [ -z "$(git config user.name)" ]; then git config user.name "$("$GH" api user -q .login)"; fi
# Commit with GitHub's private no-reply address so your real email isn't published.
git config user.email "$("$GH" api user -q '.id')+$("$GH" api user -q .login)@users.noreply.github.com"

git add -A
if ! git diff --cached --quiet; then
  if git rev-parse HEAD >/dev/null 2>&1; then MSG="Update Voice Cloner"; else MSG="Voice Cloner: local voice cloning app for macOS"; fi
  git commit -q -m "$MSG" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01CF2vDhVbnJ7xRhivdAbsbb"
fi

if git remote get-url origin >/dev/null 2>&1; then
  # Rewrite the author on commits not yet pushed, in case they used a private email.
  if ! git rev-parse --verify -q origin/main >/dev/null; then
    git rebase -q --root --exec 'git commit -q --amend --no-edit --reset-author' || true
  fi
  git push -u origin main
else
  "$GH" repo create "$REPO" --private --source=. --remote=origin --push \
    --description "Local voice cloning for voiceovers on Apple Silicon Macs (Chatterbox + F5-TTS)"
fi

echo ""
echo "=== Pushed: $("$GH" repo view --json url -q .url) ==="
