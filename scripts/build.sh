#!/usr/bin/env bash
# Builds a standalone executable.
#
#   scripts/build.sh [target] [outfile] [program]
#
# target is a Bun compile target such as bun-linux-x64 (default: this machine). program is
# nullrivet (default) or nullrivet-response, the response broker, an executable of its own so that
# the process that decides on responses holds none of the agent's code.
#
# The grep worker is a second entry point; the grep tool finds it inside the executable by its path
# relative to src/, so the entry points must keep that layout. The executable does not load .env or bunfig.toml from the directory it
# runs in: a repository must not be able to configure the agent or preload code into it.
set -euo pipefail

target="${1:-}"
program="${3:-nullrivet}"
outfile="${2:-dist/$program}"

case "$program" in
  nullrivet) entries=(src/main.ts src/tools/grep-worker.ts) ;;
  nullrivet-response) entries=(src/response/main.ts) ;;
  *)
    echo "unknown program $program: nullrivet or nullrivet-response" >&2
    exit 2
    ;;
esac

args=(
  build "${entries[@]}"
  --compile --minify
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig
  --outfile "$outfile"
)
if [[ -n "$target" ]]; then
  args+=(--target "$target")
fi

bun "${args[@]}"
