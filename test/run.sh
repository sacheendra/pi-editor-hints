#!/bin/sh
# Creates a test-only venv in test/.venv on first run, then runs the harness.
# Extra arguments go to the harness, e.g. --mode regular --pad 0 --log-dir /tmp/logs
set -e
here=$(cd "$(dirname "$0")" && pwd)
venv="$here/.venv"
if [ ! -x "$venv/bin/python" ]; then
	python3 -m venv "$venv"
	"$venv/bin/pip" install -q -r "$here/requirements.txt"
fi
exec "$venv/bin/python" "$here/harness.py" "$@"
