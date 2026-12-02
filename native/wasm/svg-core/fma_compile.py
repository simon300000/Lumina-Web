# SPDX-License-Identifier: AGPL-3.0-only
"""Compiler launcher that rounds contracted a*b+c expressions like the macOS arm64 wheel.

With Clang's default -ffp-contract=on, the front end marks such expressions with llvm.fmuladd.
arm64 computes them with one rounding (FMADD), but WebAssembly has no such instruction and would
round twice. This launcher keeps Clang's choice of expressions and replaces the marker with
llvm.fma, which becomes a call to the exact fma()/fmaf(). It runs before any optimization, so the
decision cannot change. Only float and double are replaced.
"""
import re
import subprocess
import sys

command = sys.argv[1:]
source = next((a for a in command if a.endswith((".c", ".cpp"))), None)
if "-c" not in command:  # linking
    sys.exit(subprocess.call(command))
if source is None:
    sys.exit(f"fma_compile.py found no .c or .cpp file: {command}")
output = command[command.index("-o") + 1]
ir = output + ".ll"
compiler = command[0]

front = [a for a in command if a != "-c"]
front[front.index("-o") + 1] = ir
code = subprocess.call([*front, "-S", "-emit-llvm", "-Xclang", "-disable-llvm-passes"])
if code:
    sys.exit(code)
with open(ir, encoding="utf-8") as f:
    text = f.read()
text, count = re.subn(r"@llvm\.fmuladd\.(f32|f64)\b", r"@llvm.fma.\1", text)
left = re.search(r"llvm\.fmuladd\.(?!f128)\S+", text)
if left:
    sys.exit(f"{source}: unexpected {left.group()}")
with open(ir, "w", encoding="utf-8") as f:
    f.write(text)

# The second step needs the options that affect code generation. The first step has used the
# others. Stop for an unknown option, so that a new one is never ignored.
CODE_GENERATION = re.compile(r"-O[0-3s]$|-pthread$|-fwasm-exceptions$|-fPIC$")
FRONT_END = re.compile(r"-[DIW]|-std=|-ffile-prefix-map=|-fvisibility|-MD$|-c$")
WITH_VALUE = ("-o", "-include", "-isystem", "-MT", "-MF")
keep = []
options = iter(command[1:])
for option in options:
    if option in WITH_VALUE:
        next(options)
    elif CODE_GENERATION.match(option):
        keep.append(option)
    elif option != source and not FRONT_END.match(option):
        sys.exit(f"fma_compile.py does not know this option: {option}")
sys.exit(subprocess.call([compiler, *keep, "-Wno-override-module", "-c", ir, "-o", output]))
