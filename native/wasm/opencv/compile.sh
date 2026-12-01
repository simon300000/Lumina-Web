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
# float32: the product is exact in double, so the double sum rounded to float32 is the fused result
# unless its low 29 bits are exactly one half; only then call fmaf. This is inlined for speed.
# float64: call fma. A file may already declare llvm.fma; keep only one declaration of each type.
awk '
  /@llvm\.fmuladd\.f32/ { used = 1; if (/^declare /) next }
  { gsub(/@llvm\.fmuladd\.f32/, "@lumina_fmaf"); gsub(/@llvm\.fmuladd\./, "@llvm.fma.") }
  /^declare / && match($0, /@llvm\.fma\.[a-z0-9]+/) { if (seen[substr($0, RSTART, RLENGTH)]++) next }
  { print }
  END {
    if (!used) exit
    if (!seen["@llvm.fma.f32"]) print "declare float @llvm.fma.f32(float, float, float)"
    print "define internal float @lumina_fmaf(float %a, float %b, float %c) alwaysinline {"
    print "  %x = fpext float %a to double"
    print "  %y = fpext float %b to double"
    print "  %z = fpext float %c to double"
    print "  %product = fmul double %x, %y"
    print "  %sum = fadd double %product, %z"
    print "  %bits = bitcast double %sum to i64"
    print "  %low = and i64 %bits, 536870911"
    print "  %half = icmp eq i64 %low, 268435456"
    print "  br i1 %half, label %slow, label %fast"
    print "slow:"
    print "  %exact = call float @llvm.fma.f32(float %a, float %b, float %c)"
    print "  ret float %exact"
    print "fast:"
    print "  %rounded = fptrunc double %sum to float"
    print "  ret float %rounded"
    print "}"
  }' "$out.ll" > "$out.fma.ll"
"$compiler" "${second[@]}" -Wno-unused-command-line-argument -c "$out.fma.ll" -o "$out"
rm -f "${out:?}.ll" "${out:?}.fma.ll"
