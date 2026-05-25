#!/usr/bin/env bash
# convert.sh — usage: ./convert.sh input.pdf output.md

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYTHON="$SCRIPT_DIR\.venv\Scripts\python.exe"

"$PYTHON" - "$1" "$2" <<'PY'
import sys
import pymupdf4llm

in_path, out_path = sys.argv[1], sys.argv[2]
md = pymupdf4llm.to_markdown(in_path)
with open(out_path, "w", encoding="utf-8") as f:
    f.write(md)
print(f"Wrote {len(md)} chars to {out_path}")
PY