#!/bin/sh
# Regenerates test/vectors/*.json from the repository's own Tomato code (see tools/make_vectors.tom).
#   TOMATO=/path/to/tomato  sh tools/make-vectors.sh
# TOMATO is a `tomato` that can compile (it needs clang) and that can read the repository's compiler sources: the one built from
# compiler/bootstrap/tomato.ll (docs: compiler/bootstrap/README.md, one clang command) or any release new enough to parse them.
# The sources the script imports (compiler/src/*.tom) are COPIED next to a copy of the script in a temporary folder, because a Tomato
# module is found next to the program; nothing in the repository is changed except test/vectors/.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
tomato=${TOMATO:-tomato}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$root"/compiler/src/*.tom "$work"/
cp "$here/make_vectors.tom" "$work/make_vectors.tom"
mkdir "$work/out"
(cd "$work" && "$tomato" run make_vectors.tom)
mkdir -p "$here/../test/vectors"
cp "$work"/out/*.json "$here/../test/vectors/"
