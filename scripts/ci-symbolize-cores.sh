#!/usr/bin/env bash
#
# Symbolize Linux core dumps produced during a test run.
#
# For every core file passed as an argument (default: glob /tmp/core.*) we
# recover the executable that produced it (from the core's embedded `execfn`),
# then run gdb over the core to emit a full backtrace of *every* thread. A copy
# of the exact executable is placed next to the backtrace so the uploaded
# artifact is self-contained and can be re-symbolized offline.
#
# The executable matters: v8 / deno_core is statically linked into the test
# binary, so without the exact binary a core is useless (gdb prints
# "core file may not match specified executable file" and symbol-less frames).
#
# Usage:
#   scripts/ci-symbolize-cores.sh [core ...]
#
# Env:
#   CORES_GLOB   Glob used when no cores are given (default: /tmp/core.*)
#   CORES_OUT    Directory for backtraces + binaries (default: /tmp/voidmerge-core-dumps)
#
# Exits 0 unless gdb itself fails, so it is safe to run in a `failure()`
# workflow step.

set -uo pipefail

out_dir="${CORES_OUT:-/tmp/voidmerge-core-dumps}"
mkdir -p "$out_dir"

if [ "$#" -gt 0 ]; then
  cores=("$@")
else
  shopt -s nullglob
  cores=(${CORES_GLOB:-/tmp/core.*})
fi

if [ "${#cores[@]}" -eq 0 ]; then
  echo "ci-symbolize-cores: no core files found"
  exit 0
fi

if ! command -v gdb >/dev/null 2>&1; then
  echo "ci-symbolize-cores: gdb not found, attempting to install"
  if command -v apt-get >/dev/null 2>&1; then
    (sudo apt-get update && sudo apt-get install -y gdb) || true
  fi
fi

rc=0
for core in "${cores[@]}"; do
  [ -e "$core" ] || continue
  name="$(basename "$core")"
  bt="$out_dir/${name}.bt.txt"

  # core_pattern is /tmp/core.%e.%p, so the core name only carries the basename
  # of the executable. Recover the full path from the core notes.
  exe="$(file -b "$core" 2>/dev/null \
    | sed -n "s/.*execfn: '\([^']*\)'.*/\1/p")"

  # Fallback: if the embedded path isn't present (e.g. the core was produced in
  # a different workspace), derive the executable basename from the core
  # filename (`core.<exe>.<pid>`) and look for it in the build output dirs.
  if [ ! -x "$exe" ]; then
    exe_name="$(basename "$core" | sed -n 's/^core\.\(.*\)\.[0-9][0-9]*$/\1/p')"
    for cand in \
      "target/debug/deps/$exe_name" \
      "target/debug/$exe_name" \
      "rs/voidmerge/target/debug/deps/$exe_name" \
      "rs/voidmerge/target/debug/$exe_name"; do
      if [ -x "$cand" ]; then
        exe="$cand"
        break
      fi
    done
  fi

  {
    echo "==== core: $core ===="
    echo "execfn: ${exe:-<unknown>}"
    echo
  } > "$bt"

  if [ -z "$exe" ] || [ ! -x "$exe" ]; then
    echo "ci-symbolize-cores: could not locate executable for $core"
    echo "could not locate executable for core; cannot symbolize" >> "$bt"
    cat "$bt"
    rc=1
    continue
  fi

  # Always keep the exact binary so the artifact can be re-analyzed offline.
  cp -f "$exe" "$out_dir/" 2>/dev/null || true

  if command -v gdb >/dev/null 2>&1; then
    gdb --batch -q \
      -ex "set pagination off" \
      -ex "set print thread-events off" \
      -ex "set debuginfod enabled off" \
      -ex "echo \n\n### info threads ###\n" \
      -ex "info threads" \
      -ex "echo \n\n### info registers ###\n" \
      -ex "info registers" \
      -ex "echo \n\n### thread apply all bt full ###\n" \
      -ex "thread apply all bt full" \
      -ex "quit" \
      "$exe" "$core" >> "$bt" 2>&1 || rc=$?
  else
    echo "gdb unavailable; exact binary saved for offline analysis" >> "$bt"
  fi

  echo "----- $bt -----"
  cat "$bt"
done

exit "$rc"
