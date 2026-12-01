#!/bin/bash
# Opens Voice Cloner in your browser. Close this Terminal window to quit.
cd "$(dirname "$0")" || exit 1
if [ ! -x .venvs/app/bin/python ]; then
  echo "Run Setup.command first."
  read -r -p "Press Return to close."
  exit 1
fi
echo "Starting Voice Cloner… (close this window to quit)"
exec .venvs/app/bin/python app/server.py
