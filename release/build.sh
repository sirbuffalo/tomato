#!/bin/sh
# Builds the release files in release/out/: tomato-VERSION.tar.gz (the package that `tomato install` and `tomato update` install from)
# and latest.json (what `tomato update` reads). TOMATO_RELEASE_PREBUILT="OS-ARCH=FILE ..." (linux-x86_64, linux-aarch64, darwin-arm64, ...)
# also puts those built `tomato` programs in the archive as prebuilt/OS-ARCH/tomato: an install takes the one for its machine, and every
# other machine builds from compiler/bootstrap/tomatoc.ll with one clang command. The archive also holds install-native.sh, written below: it
# is only for the 0.51 shell `tomato update`, which runs it, and the first release after this one drops it. Upload the archive to a GitHub release tagged vVERSION and attach
# latest.json to the release too (tomato update falls back to it); site/build.sh copies it into site/. Usage: release/build.sh [ARCHIVE_URL]
set -e
root="$(cd "$(dirname "$0")/.." && pwd)"
sha256() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$@"; else sha256sum "$@"; fi; }   # macOS has shasum, some Linux systems only sha256sum
version="$(cat "$root/VERSION")"
repo="${TOMATO_REPO:-sirbuffalo/tomato}"
url="${1:-https://github.com/$repo/releases/download/v$version/tomato-$version.tar.gz}"
out="${TOMATO_RELEASE_OUT:-$root/release/out}"; stage="$out/tomato-$version"
# refuse to wipe a folder that is not (or does not look like) release output
if [ -e "$out" ] && [ -n "$(ls -A "$out" 2>/dev/null)" ] && [ ! -f "$out/latest.json" ]; then echo "error: $out is not empty and not release output; refusing to delete it" >&2; exit 1; fi
rm -rf "$out"; mkdir -p "$stage/native" "$stage/runtime" "$stage/std" "$stage/compiler/bootstrap" "$stage/compiler/src"
cp "$root/VERSION" "$stage/"
# The one hop (docs/shell-to-tomato-plan.md, stage 2): a 0.51 install runs the shell `tomato update`, which unpacks the archive with the system
# tar and runs its install-native.sh with TOMATO_HOME and TOMATO_BIN set. This script is not a file of the repository: it only starts the program
# of the archive (the prebuilt one, else one built from the IR with one clang command) with `install`, which does the installing. From the
# release that this archive installs on, `tomato update` is the Tomato one and never reads this file.
cat > "$stage/install-native.sh" <<'HOP'
#!/bin/sh
set -e
here="$(cd "$(dirname "$0")" && pwd)"
bin="$here/prebuilt/$(uname -s | tr 'A-Z' 'a-z')-$(uname -m)/tomato"
if [ ! -x "$bin" ] || ! "$bin" version >/dev/null 2>&1; then
  command -v clang >/dev/null || { echo "clang is required (on a Mac: xcode-select --install)" >&2; exit 1; }
  echo "building tomato from compiler/bootstrap/tomatoc.ll ..."
  clang -O1 -Wno-override-module -o "$here/tomato" "$here/compiler/bootstrap/tomatoc.ll" "$here/runtime/tomato_rt.c" -pthread -lm $([ "$(uname)" = Linux ] && echo -ldl)
  bin="$here/tomato"
fi
exec "$bin" install
HOP
chmod +x "$stage/install-native.sh"
cp "$root/native/tomato-repl" "$root/native/tomato-jsc.js" "$stage/native/"
for p in ${TOMATO_RELEASE_PREBUILT:-}; do
  plat="${p%%=*}"; file="${p#*=}"
  case "$plat" in *[!a-z0-9_-]*|"") echo "error: TOMATO_RELEASE_PREBUILT: '$plat' is not OS-ARCH" >&2; exit 1 ;; esac
  [ -x "$file" ] || { echo "error: TOMATO_RELEASE_PREBUILT: $file is not a program" >&2; exit 1; }
  mkdir -p "$stage/prebuilt/$plat"; cp "$file" "$stage/prebuilt/$plat/tomato"
done
mkdir -p "$stage/site/wasm"
cp "$root/site/wasm/tomatoc.wasm" "$root/site/wasm/runtime.wasm" "$root/site/wasm/wasi.js" "$root/site/wasm/llvm.js" "$root/site/wasm/tomato.js" "$root/site/wasm/SOURCE.sha256" "$stage/site/wasm/"
cp "$root/runtime/tomato_rt.c" "$root/runtime/tomato_inline.ll" "$stage/runtime/"
cp "$root/std/"*.tom "$root/std/errors.txt" "$stage/std/"; cp -R "$root/std/builtin" "$stage/std/"
cp "$root/compiler/bootstrap/tomatoc.ll" "$root/compiler/bootstrap/split.awk" "$root/compiler/bootstrap/build-object.sh" "$stage/compiler/bootstrap/"
cp "$root/compiler/src/repledit.tom" "$root/compiler/src/lexer.tom" "$root/compiler/src/hltomato.tom" "$stage/compiler/src/"   # the repl's line editor, which `tomato install` builds
cp -R "$root/examples" "$stage/examples"
tar -czf "$out/tomato-$version.tar.gz" -C "$out" "tomato-$version"
rm -rf "$stage"
sum="$(sha256 "$out/tomato-$version.tar.gz" | cut -d' ' -f1)"
printf '{\n  "version": "%s",\n  "url": "%s",\n  "sha256": "%s"\n}\n' "$version" "$url" "$sum" > "$out/latest.json"
echo "built $out/tomato-$version.tar.gz and $out/latest.json"
