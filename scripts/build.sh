#!/usr/bin/env bash
# Builds a standalone executable.
#
#   scripts/build.sh [target] [outfile]
#
# target is a Bun compile target such as bun-linux-x64 (default: this machine).
#
# The grep worker and the daemon's metrics export are entry points of their own; the grep tool and
# the daemon find them inside the executable by their paths relative to src/, so the entry points
# must keep that layout. The export holds the OpenTelemetry SDK, which a start of the CLI would
# otherwise load every time. The executable does not load .env or bunfig.toml from the directory it
# runs in: a repository must not be able to configure the agent or preload code into it.
set -euo pipefail

target="${1:-}"
outfile="${2:-dist/nullrivet}"

args=(
  build src/main.ts src/tools/grep-worker.ts src/telemetry/otlp.ts
  --compile --minify
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig
  --outfile "$outfile"
)
if [[ -n "$target" ]]; then
  args+=(--target "$target")
fi

bun "${args[@]}"
