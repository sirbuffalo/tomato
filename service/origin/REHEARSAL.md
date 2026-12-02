# Verify the first tagged publication

The approved fixture is `tomatolang/seeds-rehearsal-fixture` with one commit and one annotated `v1.0.0` tag. It belongs to the private Seeds account `seeds-smoke-dec01`. If you reuse the recipe with a different rehearsal account, put its exact username in `tomato.toml` before committing or tagging. Recompute the expected content hash, commit and tag IDs for that account.

## Reproduce the local fixture

Run this in a shell with the Tomato CLI on PATH. It creates a scratch repository with no remote.

```sh
fixture=$(mktemp -d)
mkdir "$fixture/src"
cat >"$fixture/tomato.toml" <<'EOF'
[seed]
name = "seeds-smoke-dec01/hello"
version = "1.0.0"
tomato = "0.51"
modules = ["hello"]
EOF
cat >"$fixture/src/hello.tom" <<'EOF'
export def greeting() -> str:
    return "Hello from Seeds"
EOF
cat >"$fixture/SEED.md" <<'EOF'
# Hello

A minimal seed for a registry publication rehearsal.
EOF

git -C "$fixture" init -q --initial-branch=main --object-format=sha1
git -C "$fixture" config user.name 'Seeds rehearsal fixture'
git -C "$fixture" config user.email fixture@example.invalid
git -C "$fixture" config core.autocrlf false
git -C "$fixture" config core.hooksPath /dev/null
git -C "$fixture" add tomato.toml src/hello.tom SEED.md
GIT_AUTHOR_DATE=2026-12-02T00:00:00Z GIT_COMMITTER_DATE=2026-12-02T00:00:00Z \
  git -C "$fixture" -c commit.gpgsign=false commit -qm 'Add minimal rehearsal seed'
GIT_COMMITTER_DATE=2026-12-02T00:00:00Z \
  git -C "$fixture" -c tag.gpgsign=false tag -a v1.0.0 -m 'Rehearsal seed 1.0.0'
(cd "$fixture" && tomato seed check)
git -C "$fixture" show v1.0.0:tomato.toml
git -C "$fixture" rev-parse refs/tags/v1.0.0 'refs/tags/v1.0.0^{}'
```

The expected content hash is `sha256:f3effb13fdea3720784dc0a0661968253f75b0a927b4fba734934130169e0a63`. The annotated tag object is `52d6a1349da586b449100d6cccba914179dd3148` and its peeled commit is `13f0893d17c9a07a89990eae54d9fd39947e9836`.

## Submit the approved tag

After the lead publishes the approved refs, check that unauthenticated Git returns the expected tag object and peeled commit.

```sh
git ls-remote --tags https://github.com/tomatolang/seeds-rehearsal-fixture.git \
  refs/tags/v1.0.0 'refs/tags/v1.0.0^{}'
```

With Access and Seeds sign-in active, open `https://seeds-rehearsal.tomatolang.com/submit` as `seeds-smoke-dec01`. Enter `hello` in **Seed name** and `https://github.com/tomatolang/seeds-rehearsal-fixture.git` in **Git repository URL**. Leave repository options blank, complete Turnstile and select **Submit seed** once. Wait for the status page to report publication. Check `/seeds/seeds-smoke-dec01/hello/versions/1.0.0` and its tagged README.

## Export the signed artifacts

The commands below cover a fresh rehearsal index with one published version. Before submission, `/index/head.toml` should return 404 on the private socket. After submission, the first head should have serial 1 and one log entry. Use Python 3.11 or later to read the TOML.

```sh
set -eu
rehearsal_socket=/data/davis-byre/tomato-seeds-rehearsal/run/origin.sock
rehearsal_host=seeds-rehearsal.tomatolang.com
export_dir=$(mktemp -d)
rehearsal_index="$export_dir/index"
mkdir "$rehearsal_index"

export_object() {
  mkdir -p "$rehearsal_index/$(dirname "$1")"
  curl --fail --silent --show-error --unix-socket "$rehearsal_socket" \
    -H "Host: $rehearsal_host" -H 'CF-Connecting-IP: 192.0.2.10' \
    "http://localhost/index/$1" >"$rehearsal_index/$1"
}

for object in head.toml head.toml.sig log/checkpoint heads/1.toml heads/1.toml.sig \
  heads/1.checkpoint log/tile/entries/000.p/1 log/proof/inclusion/1/0; do
  export_object "$object"
done
cmp "$rehearsal_index/head.toml" "$rehearsal_index/heads/1.toml"
cmp "$rehearsal_index/head.toml.sig" "$rehearsal_index/heads/1.toml.sig"
cmp "$rehearsal_index/log/checkpoint" "$rehearsal_index/heads/1.checkpoint"

python3 - "$rehearsal_index" >"$export_dir/pieces" <<'PY'
import re, sys, tomllib
from pathlib import Path

index = Path(sys.argv[1])
head = tomllib.loads((index / "head.toml").read_text())
if head["serial"] != 1 or head["log"]["size"] != 1:
    raise SystemExit("Expected serial 1 with a single log entry.")
paths = set()
for piece in head["piece"]:
    digest = piece["sha256"]
    if not re.fullmatch(r"[0-9a-f]{64}", digest) or piece["path"] != f"pieces/{digest}.tar":
        raise SystemExit("Unexpected piece path.")
    paths.add(piece["path"])
print(*sorted(paths), sep="\n")
PY
while IFS= read -r piece; do
  export_object "$piece"
done <"$export_dir/pieces"
printf '%s\n' "$rehearsal_index"
```

## Verify independently

Copy the exported `index` folder to the verification host. From the repository root, set `rehearsal_index` to that absolute path and `rehearsal_public_key` to the independently pinned rehearsal public key. Set `rehearsal_mirror` to a separate scratch Git repository configured for signed commits. The mirror verifies the head and checkpoint signatures, the log root, the signed piece hashes, and the Tomato client update. Use a fresh client state directory for the direct client check.

```sh
node service/tools/mirror "$rehearsal_index" "$rehearsal_mirror" "$rehearsal_public_key"
git -C "$rehearsal_mirror" log -1 --format=%s
rehearsal_client_state=$(mktemp -d)
TOMATO_HOME="$rehearsal_client_state" tomato seed registry add rehearsal "$rehearsal_index" \
  --key "$(cat "$rehearsal_public_key")"
TOMATO_HOME="$rehearsal_client_state" tomato seed registry update rehearsal
TOMATO_HOME="$rehearsal_client_state" tomato seed info seeds-smoke-dec01/hello@1.0.0 --registry rehearsal
```

Verify the inclusion response against the signed head and raw entry. A one-leaf tree has an empty proof path and root `SHA256(0x00 || leaf)`.

```sh
python3 - "$rehearsal_index" <<'PY'
import hashlib, sys, tomllib
from pathlib import Path

index = Path(sys.argv[1])
head_bytes = (index / "head.toml").read_bytes()
head = tomllib.loads(head_bytes.decode())
proof = tomllib.loads((index / "log/proof/inclusion/1/0").read_text())
tile = (index / "log/tile/entries/000.p/1").read_bytes()
leaf = tile[2:]
if int.from_bytes(tile[:2], "big") != len(leaf) or not leaf.endswith(b"\n"):
    raise SystemExit("Unexpected entry tile framing.")
if proof != {"format": 1, "kind": "inclusion", "size": 1, "index": 0, "path": []}:
    raise SystemExit("Unexpected first-leaf proof.")
if head["serial"] != 1 or head["log"]["size"] != 1 or hashlib.sha256(b"\0" + leaf).hexdigest() != head["log"]["root"]:
    raise SystemExit("First-leaf proof disagrees with the signed head.")
fields = leaf.decode().split()
if len(fields) != 8 or fields[:5] != [
    "v1", "version", "seeds-smoke-dec01/hello", "1.0.0", "13f0893d17c9a07a89990eae54d9fd39947e9836",
] or fields[6] != "sha256:f3effb13fdea3720784dc0a0661968253f75b0a927b4fba734934130169e0a63":
    raise SystemExit("The log entry differs from the approved fixture.")
print("Verified first inclusion. Head identity:", head["serial"], hashlib.sha256(head_bytes).hexdigest())
PY
```

Record the version, commit, content hash, and the verified serial and head digest. Keep the rehearsal verification key and mirror separate from the production witness.

### Mac without Node or Tomato

The Mac can verify the head signature and recompute the first-leaf root with its pinned key and the exported index folder. Run the full mirror and client checks above on a host with Node and Tomato to also verify the checkpoint signature and pieces. Compare the head digest across the two hosts.

```sh
set -eu
allowed_signers=$(mktemp)
printf 'tomato %s\n' "$(cat "$rehearsal_public_key")" >"$allowed_signers"
ssh-keygen -Y verify -f "$allowed_signers" -I tomato -n tomato-seeds-index-v1 \
  -s "$rehearsal_index/head.toml.sig" <"$rehearsal_index/head.toml"
grep -qx 'serial = 1' "$rehearsal_index/head.toml"
grep -qx 'size = 1' "$rehearsal_index/head.toml"
printf '%s\n' 'format = 1' 'kind = "inclusion"' 'size = 1' 'index = 0' 'path = []' \
  | cmp - "$rehearsal_index/log/proof/inclusion/1/0"
tile="$rehearsal_index/log/tile/entries/000.p/1"
leaf_size=$(od -An -N2 -tu1 "$tile" | awk 'NF == 2 { print 256 * $1 + $2 }')
test "$leaf_size" -gt 0
test "$leaf_size" -eq "$(tail -c +3 "$tile" | wc -c)"
leaf_root=$({ printf '\000'; tail -c +3 "$tile"; } | shasum -a 256 | awk '{ print $1 }')
signed_root=$(awk -F'"' '/^root = "/ { print $2 }' "$rehearsal_index/head.toml")
test "$leaf_root" = "$signed_root"
shasum -a 256 "$rehearsal_index/head.toml"
```
