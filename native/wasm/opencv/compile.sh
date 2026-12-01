#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Compiler launcher: "compile.sh emcc args...". Arm64 compilers turn "a * b + c" within one C++
# expression into a fused multiply-add, and the reference wheel is built that way. WebAssembly has no
# such instruction, so clang would round twice. This replaces the marked expressions
# (llvm.fmuladd, "may be fused") by llvm.fma, which becomes a call to fma/fmaf.
set -euo pipefail
compiler="$1"; shift
out="" compile=0 source=0
for ((i = 1; i <= $#; i++)); do
  case "${!i}" in
    -c) compile=1 ;;
    -o) j=$((i + 1)); out="${!j}" ;;
    *.c | *.cc | *.cpp) source=1 ;;
  esac
done
if [ $compile$source != 11 ]; then exec "$compiler" "$@"; fi

first=() second=() skip=0
for arg in "$@"; do
  if [ $skip = 1 ]; then skip=0; continue; fi
  case "$arg" in
    -c) continue ;;
    -o) skip=1; continue ;;
  esac
  first+=("$arg")
  # Only code generation options matter for the second step.
  case "$arg" in -O* | -f* | -m* | -s*) second+=("$arg") ;; esac
done
"$compiler" "${first[@]}" -ffp-contract=on -Xclang -disable-llvm-passes -emit-llvm -S -o "$out.ll"
# A file may already declare llvm.fma; keep only the first declaration of each type.
awk '{ gsub(/@llvm\.fmuladd\./, "@llvm.fma.") }
  /^declare / && match($0, /@llvm\.fma\.[a-z0-9]+/) { if (seen[substr($0, RSTART, RLENGTH)]++) next }
  { print }' "$out.ll" > "$out.fma.ll"
"$compiler" "${second[@]}" -Wno-unused-command-line-argument -c "$out.fma.ll" -o "$out"
rm -f "$out.ll" "$out.fma.ll"
