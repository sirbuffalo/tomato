# Seeds registry origin on Biggie

The origin runs the shared Seeds site, account and publishing API, Git verifier, and signed index in Node. SQLite stores relational state, delayed jobs, the mail outbox, and signed objects. The database uses WAL and full synchronization. An exclusive lock admits one origin or migration at a time. The background runner handles one job at a time and reclaims interrupted jobs at startup. Each signed head and its checkpoint become visible together. Archived heads become public only after the current serial reaches them.

## Prepare the isolated origin

The operator runs these commands as the lingering rootless Podman user on Biggie. Use the reviewed revision of this repo. The connector is the separate `tomato-seeds-tunnel.service`. Keep its ingress denied while preparing the origin. It will forward `seeds.tomatolang.com` to `unix:/data/davis-byre/tomato-seeds/run/origin.sock` with canonical Host and Cloudflare's client IP. The socket belongs to the host Podman user via the container's UID 10001 mapping. The connector runs under that same host identity. Every other origin route requires exactly one well-formed `CF-Connecting-IP`; the socket's private directory enforces which host identities can supply that header.

```sh
cd service
podman build -t localhost/tomato-seeds:production -f origin/Containerfile .
podman image inspect localhost/tomato-seeds:production --format '{{.Id}}'

base=/data/davis-byre/tomato-seeds
install -d -m 0700 "$base"/data "$base"/ops "$base"/secrets "$base"/run
test ! -e "$base/data/registry.sqlite"   # First install only.
```

Put the following files in `secrets/` with mode 0600 owned by the rootless Podman user. Supply values through private file provisioning. Use separate production keys and a fresh database. Generate four independent random 32-byte values encoded as text. The Ed25519 file is the base64 PKCS#8 file created by `service/tools/keygen`. Keep the generated `index-signing.pub` in `ops/` and independently off host. Redirect the key generator's standard output to a private destination or discard it because it includes the private key.

| Secret file | Purpose |
| --- | --- |
| `seal-key` | Encrypt sealed account state and mail |
| `email-hmac-key` | Look up normalized addresses |
| `ip-hmac-key` | Scope abuse counters |
| `pow-hmac-secret` | Bind CLI human-check challenges |
| `index-signing-key` | Sign the index and checkpoint |
| `resend-api-key` | Dedicated Resend sending key for tomatolang.com |
| `turnstile-secret` | Verify challenges for seeds.tomatolang.com |

Put the public Turnstile widget key in `ops/turnstile-site-key`. Use `preview` for the private rehearsal or the agreed privacy effective date in YYYY-MM-DD for opening.

```sh
run_origin() {
  podman run --rm --pull=never --network=none \
    --userns=keep-id:uid=10001,gid=10001 --user 10001:10001 \
    --read-only --cap-drop=ALL --security-opt=no-new-privileges \
    -v "$base/data:/data:rw" -v "$base/ops:/ops:ro" \
    localhost/tomato-seeds:production "$@"
}
run_origin migrate
run_origin configure /ops/turnstile-site-key preview

install -D -m 0644 origin/tomato-seeds.container \
  "$HOME/.config/containers/systemd/tomato-seeds.container"
systemctl --user daemon-reload
systemctl --user start tomato-seeds.service
```

The Quadlet starts at `default.target` with no interactive login. Check linger and the user unit in the host's normal service context. The runtime uses a read-only image, no Linux capabilities, 768 MiB of memory, 96 PIDs, and one queued verifier. Biggie delegates memory and PIDs. Nice lowers scheduling priority on the host. Git uses public HTTPS on IPv4, pins a checked DNS result for each hop, and caps concurrent connections and protocol reads. If you introduce a locally routed public-prefix network on Biggie, deny that prefix for the container at the host boundary before reopening ingress.

The signup budget starts at 30 completed accounts per UTC day. The outbox reserves a maximum of 90 Resend calls per UTC day and 2,700 per UTC month, counting all retries and ambiguous sends. Confirm the shared Resend Free account has room for this allocation. Resend may throttle or exhaust its account-wide allowance earlier. Check mailbox delivery and logs during rehearsal. Fixed limits are 512 MiB of SQLite pages and 256 MiB of index objects, with a read-only threshold set in shared storage settings. Keep additional capacity for WAL, backup staging, and the encrypted outbox. Watch for job failures, dead letters, storage warnings, exhausted mail budget, and failed backup units.

## Smoke and cutover

```sh
systemctl --user status tomato-seeds.service tomato-seeds-tunnel.service
systemctl --user list-dependencies default.target | rg tomato-seeds
loginctl show-user "$(id -un)" --property=Linger
curl --fail --unix-socket "$base/run/origin.sock" \
  -H 'Host: seeds.tomatolang.com' http://localhost/healthz
curl --fail --unix-socket "$base/run/origin.sock" \
  -H 'Host: seeds.tomatolang.com' -H 'CF-Connecting-IP: 192.0.2.10' http://localhost/seeds
systemctl --user restart tomato-seeds.service
curl --retry 10 --retry-connrefused --fail --unix-socket "$base/run/origin.sock" \
  -H 'Host: seeds.tomatolang.com' http://localhost/healthz
```

Check the linger-based activation from the same user manager after a planned host reboot or a coordinated user-manager restart. Keep that test separate from the initial restart. Filesystem permissions should show `0700` on `run/` and `0600` on the socket.

### Isolated provider rehearsal

Use the same reviewed image in a second container. The `rehearsal` profile accepts only `https://seeds-rehearsal.tomatolang.com` and refuses a database configured for production. It uses the full registry routes, public Git transport, and Resend adapter, with delivery restricted to the single address in `secrets/rehearsal-mail-recipient`. Use a fresh data directory, separate random and signing keys, and a Free Turnstile widget restricted to the rehearsal hostname. The signed registry copies use different keys and start at serial 0. Keep rehearsal heads and its public key out of the production mirror and client configuration.

```sh
rehearsal=/data/davis-byre/tomato-seeds-rehearsal
install -d -m 0700 "$rehearsal"/data "$rehearsal"/ops "$rehearsal"/secrets "$rehearsal"/run
# Provision the rehearsal widget key in ops and the application, widget
# and allowed-recipient files in secrets. Mount the approved sending key alone.
image=localhost/tomato-seeds:production
rehearse() {
  podman run --rm --pull=never --userns=keep-id:uid=10001,gid=10001 --user 10001:10001 \
    --read-only --cap-drop=ALL --security-opt=no-new-privileges \
    -e TOMATO_ORIGIN_PROFILE=rehearsal -v "$rehearsal/data:/data:rw" "$@"
}
rehearse --network=none "$image" migrate
rehearse --network=none -v "$rehearsal/ops:/ops:ro" "$image" configure /ops/turnstile-site-key preview
rehearse -d --name tomato-seeds-rehearsal --network=pasta:--no-map-gw \
  --memory=768m --memory-swap=768m --pids-limit=96 \
  -v "$rehearsal/run:/run/seeds:rw" -v "$rehearsal/secrets:/secrets:ro" \
  -v "$base/secrets/resend-api-key:/secrets/resend-api-key:ro" "$image" serve
curl --fail --unix-socket "$rehearsal/run/origin.sock" \
  -H 'Host: seeds-rehearsal.tomatolang.com' http://localhost/healthz
```

Before adding the rehearsal route, configure Access for the entire rehearsal hostname with a policy allowing only Davis, and require its application audience at the named connector. Set the tunnel service to `unix:/data/davis-byre/tomato-seeds-rehearsal/run/origin.sock`, preserve the rehearsal Host, and retain the deny catch-all. Verify a signed-out browser cannot reach any origin route, then verify from the allowed browser. Leave the canonical Pages hostname serving during the rehearsal. When finished, remove the rehearsal route, DNS, and widget, stop the rehearsal container, and retain or destroy its test data according to the agreed review evidence window.

The temporary Biggie rehearsal survived a Byre restart after its detached Podman invocation was launched through `systemd-run --user --scope --unit=tomato-seeds-rehearsal-runtime.scope`. A subsequent read-only check found `conmon` and `pasta` in that scope, the app in its Podman-managed `libpod-*.scope`, and both private origin sockets healthy. Keep the detached invocation in the dedicated user scope when replacing the temporary rehearsal from a Byre session. The production origin runs under its own Quadlet.

The 2026-12-01 Biggie rehearsal passed managed Turnstile and real Resend delivery. The tester requested signup in one browser, opened the email in DuckDuckGo, passed Access there, and selected Continue to reach the authenticated account. Signout, delivery and redemption of a fresh sign-in link, and return to the account page also passed. An aggregate read of the rehearsal database confirmed one verified active account, one active session, and one sent mail record for each of signup and sign-in. Signed-out requests to the rehearsal landing page, health, signup, account, catalog API, and signed head all redirected to Access. The canonical Pages site returned 200.

The reviewed source tree at `2c8ea9f81` passed health and catalog checks on Biggie with the existing rehearsal database and Access policy. The catalog loaded the bundled Quicksand font in an Access-authorized browser. The served WOFF2 matched the checked-in file byte for byte. Signed-out requests to the landing page, signup and font still redirected to Access, while the canonical Pages site returned 200. The tester's Gmail screenshot confirmed the **Tomato Seeds** sender label. An independent read-only aggregate confirmed one additional sent login link and one new active session. The account styling and checkbox interactions were verified separately on the local image.

The rehearsal database had one verified active account and zero duplicate normalized mailbox groups. SQLite enforces a unique mailbox hash. A signup request for an address that already has an active account sends a sign-in link for that account. With a valid link, the confirmation page identifies its username and offers the corresponding sign-in or account creation action. New signup and sign-in emails show a request reference in the action itself in HTML and plain text. Gmail may group messages under their existing subject. The reference is randomly generated at enqueue and reused on retry. Mail already queued at upgrade keeps its original content. Before rolling back to an image from before this change, reconcile any incomplete deliveries of mail with a request reference. The older image omits the reference, so a retry would change the provider request body under the same idempotency key.

The [tagged publication rehearsal](REHEARSAL.md) has the approved fixture's exact files and Git refs, the private submission steps, and commands to export and verify the first signed publication.

The private rehearsal published `seeds-smoke-dec01/hello@1.0.0` from the approved GitHub tag at serial 1. The version page rendered the tagged README. The private socket export matched the archived head, signature and checkpoint. Using the rehearsal key pinned on the Mac, the mirror verified the head, checkpoint, log and pieces. The inclusion proof matched the raw version leaf and a fresh Tomato client reported the approved commit and content hash. The verified head SHA-256 was `466c4617e8b3a57ad3f6971f31cc787cebbc9caeb5235b68ae5cf3bf978a0c0c`.

The Mac verified the export and verifier checksums, then independently verified the OpenSSH head signature and first inclusion proof using its separately pinned rehearsal key. It retained the receipt `1 466c4617e8b3a57ad3f6971f31cc787cebbc9caeb5235b68ae5cf3bf978a0c0c` in `~/Library/Application Support/Tomato Seeds/rehearsal/verified-publication`. Initialize the production witness separately from an authorized signed production head.

### Public-opening checklist

Keep the full registry restricted to Davis until the [architecture's launch gates](../../docs/seed-registry-architecture.md#20-the-build-plan) are satisfied. The Biggie setup changes where the service runs. The audit, sign-in review and reviewer queues remain launch gates. Items with the same priority can proceed together.

| Priority | Gate and owner | Evidence to record before opening |
| --- | --- | --- |
| 1 | **Second-human sign-in review.** Davis chooses and asks through the lead. The reviewer is unassigned. | The second person reads the sign-in code, including changes since the privately reviewed build, and records findings in writing. Use the [sign-in review guide](../docs/REVIEW-SIGNIN.md). |
| 1 | **Reviewer operations.** Davis is the intended first operator. Keep this gate open through the remaining review work and a private rehearsal. | Demonstrate report intake through resolution and the [stage 8 queues](../../docs/seed-registry-architecture.md#14-the-reviewers-page) on isolated data. Record role restrictions, actions and audit records, owner notification, and the signed publication result of an authorized test yank. |
| 1 | **Independent whole-service audit.** The lead coordinates an independent auditor after the reviewer surface is ready. | Record the reviewed revision, scope, checks and findings under [§25.3](../../docs/seed-registry-architecture.md#253-the-audit-stage-stage-14-the-last-agent-task). Verify closure of high and critical findings and Davis's written acceptance of remaining findings. Existing defensive reviews and private smoke results are supporting evidence. |
| 2 | **Privacy and recoverability.** Davis decides retention, reviews the notice and sets the actual effective date with the lead. | Confirm public hosting and mail wording and the support contact. Record the agreed retention and cleanup for Biggie and the off-host copies. Record an encrypted restore drill, ongoing collector verification and recovery ownership. The private restore drill is already recorded below. |
| 3 | **Canonical ingress and cutover.** The lead verifies configuration and operates the rollout after Davis authorizes it. | Inspect the canonical hostname, tunnel and Access policies while signed in. Demonstrate fail-closed reviewer paths and the intended coverage for any Davis-only smoke. Verify allowed mail delivery and redemption, session and signout. Check that public signup is reachable after the approved opening. Cache only explicitly public paths, include the hostname in cache keys and preserve `Cache-Control` for private routes and mutations. |

The 2026-12-03 UTC dark-ingress check found that the running connector’s latest logged remote configuration was version 2. It routes `seeds-rehearsal.tomatolang.com` to the rehearsal Unix socket with Access JWT validation and an application audience. The final catch-all returns 404 and covers the canonical hostname. Signed-out rehearsal landing and signup requests redirected to Access. The private production socket returned health 200. Cloudflare and Google public resolvers agreed on A and AAAA answers for `seeds.tomatolang.com` and returned no visible CNAME. The canonical landing matched the Pages HTML, and public `/healthz`, `/signup` and `/index/head.toml` returned the static 404 page. The signed-in check still needs to confirm the configured DNS target and Pages custom-domain association, the saved tunnel routes, and the Access application’s hostname and path coverage, allow policy and audience for any gated smoke.

### Reviewer operations evidence

Run the review migration as part of the normal offline origin migration. The reviewer UI is at `/admin` on the Node/SQLite origin. In an authorized rehearsal, protect both `/admin` and its descendants with an identity-based Access application. Pass its HTTPS team issuer in `TOMATO_ACCESS_TEAM_DOMAIN` and the application's audience in `TOMATO_ACCESS_AUDIENCE`. The origin validates the signed application JWT itself and looks up a separate local reviewer or admin role. Keep Access policy and origin roles in agreement. Confirm that the dedicated path stays private when other registry routes become public. [Cloudflare Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).

The offline origin command is `review-role /ops/access-mailbox admin "Initial reviewer role"`. In the maintenance container, mount the profile's existing `secrets/` read-only at `/secrets` in addition to the mounts used for `migrate`. The mailbox file should be private and contain the exact Access sign-in mailbox. Use Davis for the first authorized setup. The role command supports `reviewer`, `admin`, and `revoke`, retains an audit entry, and stores a keyed mailbox hash. A Seeds account gives no reviewer authority. The source work used generated test keys and synthetic roles.

| Surface | Isolated evidence |
| --- | --- |
| Report intake, release advice and override | Chromium submitted the public form, opened the report and exact release from the reviewer queue, collected fixture advice, and overrode it with a reason. The Node integration reopens the SQLite database and checks the original AI note, Git revision and human reason. |
| Access, CSRF and concurrent decisions | The integration uses signed RSA fixture assertions for the correct and wrong audiences, expired assertions and unknown identities. It checks reviewer/admin separation, cross-origin and cross-session form rejection, and one audit record for two competing overrides. |
| Emergency yank and notices | The integration takes a real Git fixture through verification and signed publication. The reviewer asks the owner to yank, then emergency-yanks and closes the report, and later undoes the yank. The next signed head includes the new transparency leaf. The backup verifier independently checks its signature. Notices go through the sealed outbox to an offline mail fixture. |
| Other operator queues | The origin has moved/conflicting and rejected tags, verification, short names, flagged signups, account search and recovery, poll health, the audit viewer, reserved/disposable lists and admin operational settings. A reviewer can request more evidence. The signed-in applicant can open Request manual verification from Your seeds, read the reviewer's request and update their evidence on the same request. The integration also checks stale decisions, evidence expiry, keeping the first commit, re-arming a rejected tag, granting a short name, an audited address reveal, and an admin setting taking effect on the next request. |

The gate remains open. A separate increment needs the listing-policy draft, publication and effective-date notice rule, and username reservation/release and transfer decisions. This implementation covers same-holder recovery. Admin-only seed takedown still requires Davis's decision. The second-human sign-in review and whole-service audit have their own gates.

The bounded settings editor covers package caps, selected polling and health settings, per-account hourly notices, evidence retention, short-name hold time and storage protection. Finish the browser editor for approved operational settings from [§17](../../docs/seed-registry-architecture.md#17-settings-what-is-not-promised-d169a), including poll tier windows (`poll_hot_days`, `poll_warm_days`), unreachable transitions (`health_unreachable_days`, `health_unreachable_grace_days`) and ordinary and safety notice ceilings (`notice_global_per_day`, `notice_safety_global_per_day`). Confirm the full operational allowlist and evidence retention with Davis. Origin identity, egress, auth, delivery configuration and compatibility controls stay in operator configuration. Exercise the queues with a real Access-signed browser session on the restricted rehearsal.

#### Local advisory model

The production seam accepts a local [llama.cpp server](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) on a private Unix socket. In a future approved rehearsal, run the model as a separate resource-limited service and mount the private socket directory into the origin. Set `TOMATO_REVIEW_MODEL_SOCKET` to the mounted socket path and `TOMATO_REVIEW_MODEL_REVISION` to the pinned model/runtime label. The 768 MiB origin container is sized for the registry. Budget model RAM and accelerator use separately. The adapter sends published rule text and enumerated facts from verification of the exact release. The model writes a short explanation from one or two checked claims, using bounded wording, and cites the primary rule. The origin independently checks the outcome, citation and every clause against the same facts. It stores accepted wording verbatim with that Git identity and displays it as escaped text in the reviewer console. Submitted text, repository paths and content, contact details, Access claims, and credentials stay out of model input. The registry requires the same deterministic checks and signed publication regardless of advice.

An isolated smoke ran official Apache-2.0 [Qwen3-0.6B Q8_0 weights](https://huggingface.co/Qwen/Qwen3-0.6B-GGUF) with [llama.cpp b12939](https://github.com/ggml-org/llama.cpp/releases/tag/b12939) using synthetic evidence. After startup, Biggie's RTX 3090 with Vulkan wrote accepted notes for all five serial cases in 2.32–3.25 seconds each. The cases covered a clean check, mismatched Git identity, mismatched manifest version, source timeout, and incomplete source-file scan. An earlier two-thread CPU smoke with the previous free-text schema missed the eight-second deadline, as did some early GPU and competing requests. Treat the local model as a zero-API-fee candidate. A gated rehearsal still needs cold-start and shared-load measurements on the current adapter, and a human check of note quality across more cases. Keep both model variables unset until then. Unsupported, missing or late output records **Unable to verify** and the reviewer sees a labeled verifier-only fallback with the objective result and individual checks.

Set the privacy effective date for the approved opening with `run_origin configure` while the Quadlet is stopped, then restart it and check health before opening. Retain the Pages route and private rehearsal until the lead is ready to operate the authorized cutover.

### Static Pages deployment

The approved 2026-12-03 UTC Cloudflare Pages upload published only `seeds-site/` from commit `2f3f30f4374470d729d97b3b65d6a5f8574d6bc2`, subtree `bc3e5d9833e4f3fec484bc09a8ea03fdff3769ca`. The reviewed tar archive SHA-256 was `c292ad537bd2194f47423460275d8afac95e03526a9e93dde1e9870827987a78`. Production deployment `c995d205-668f-4938-990b-03ed23dd84d8` has a [unique deployment URL](https://c995d205.tomato-seeds-public.pages.dev/). The previous Pages deployment available for rollback is `e1444e78-5583-417b-8904-1657149ecb75`.

The unique and [canonical](https://seeds.tomatolang.com/) landing HTML matched the archive on independent verification. The deployment operator also observed a canonical response with a single Cloudflare-injected analytics script; removing it recovered the exact source HTML. Canonical CSS, both wordmarks, square icon, favicon and Quicksand font matched the archive. The expected Pages response headers were present. Chromium opened all three cards on rendered GitHub pages and scrolled to Commands from **Use a seed**. Anonymous `/signup` and `/index/head.toml` returned the static 404 page. The signed-in canonical ingress check and the other public-opening gates are still open.

### First production publication and CLI release

Verify the first authorized production seed's Git tag, catalog, signed head, checkpoint and inclusion proof. Use the separately pinned production key for the client check. Retain the first production witness and collect a fresh encrypted backup. The archived rehearsal witness belongs to its original registry. The official Tomato release can add the separately verified production key to [the built-in registry](../../compiler/src/regclient.tom) under its own release approval. A local client can check a production head with an explicit pin before that release.

For upgrades, gate ingress first, record and copy out the latest signed serial and digest, retain the current image ID, take and verify a snapshot, stop the service, then run migrations under the new image. Restart and smoke behind the gate. Restore to an unused directory and reconcile live state before switching. Once a serial has been served, a maintenance response preserves the signed history if the exact current state cannot be served during rollback.

New mail rows select the transparent layout when queued. Older queued rows and retries keep their original renderer and provider idempotency key. Before switching back to an image from before the transparent layout, reconcile any incomplete deliveries queued with that layout. An older image cannot reproduce their payloads.

## Back up and restore

An encrypted artifact is `seeds-<UTC>-serial-<number>.tar.age` containing one consistent `registry.sqlite` and its diagnostic `snapshot-identity`. SQLite online backup captures one database view including jobs, account state, log and objects. The command checks schema, SQLite integrity, object digests, OpenSSH signature, checkpoint signature, index piece references, and the transparency prefix. It rejects the brief publication window in which database bookkeeping has yet to reconcile. Retry after the runner catches up.

Create a private `ops/backup-outbox/`, put the public age recipients in `ops/backup-recipients`, and keep the decryption identity outside Biggie. The image includes age and OpenSSH. The backup unit has no network or production secrets. Confirm the off-host collector can read the finished encrypted files and verify its receipt before removing local copies. The backup refuses to start when the local spool reaches 2 GiB. Retain hourly recovery points for the agreed window and take an extra snapshot after the first signed release and around migrations. The independent copy and key escrow are part of the recovery point. Periodically test both on a separate filesystem or host.

The Mac's hourly `com.tomatolang.seeds-backup-collector` launchd job uses a dedicated SSH key restricted on Biggie to listing, hashing and reading completed encrypted Seeds backups. It pins Biggie's host key and can catch up when the Mac's user session is available on the Biggie LAN. The first manual run found the earlier off-host copy and downloaded three newer encrypted snapshots with matching SHA-256 digests. The job ran successfully on load. A subsequent launchd kick collected a fresh systemd-produced serial-0 snapshot and verified its SHA-256. On the Mac, age decryption with the Mac-only identity, tar member checks, and immutable SQLite integrity checks passed. The database contained zero accounts and seeds and matched the serial-0 baseline. Plaintext scratch was removed. An independent signed-head witness can be initialized after the first authorized publication.

```sh
install -d -m 0700 "$base/ops/backup-outbox"
install -D -m 0644 origin/tomato-seeds-backup.service \
  "$HOME/.config/systemd/user/tomato-seeds-backup.service"
install -D -m 0644 origin/tomato-seeds-backup.timer \
  "$HOME/.config/systemd/user/tomato-seeds-backup.timer"
systemctl --user daemon-reload
systemctl --user start tomato-seeds-backup.service
systemctl --user enable --now tomato-seeds-backup.timer
journalctl --user -u tomato-seeds-backup.service -n 10
```

For a drill, decrypt the artifact in a private scratch directory, inspect the tar listing, and extract its two files. Separately retrieve the verified latest public head from your independent mirror or witness. The restore input `expected-publication` has one line with the serial, a space, and the SHA-256 of the raw signed head bytes. Use `0 -` only for a registry that has never published. Use the key pinned outside the restored artifact. A value copied solely from the artifact cannot detect rollback. If the public head advanced after the newest available backup, hold the site in maintenance and recover that generation before serving. The mirror tooling checks the independently recorded history.

```sh
# Set scratch to the absolute, mode-0700 directory on the restore host.
podman run --rm --pull=never --network=none --read-only \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --userns=keep-id:uid=10001,gid=10001 --user 10001:10001 \
  -v "$scratch:/restore:rw" --entrypoint=/usr/local/bin/node localhost/tomato-seeds:production \
  --disable-warning=ExperimentalWarning /app/dist/origin.mjs \
  restore /restore/registry.sqlite /restore/recovered.sqlite \
  /restore/index-signing.pub /restore/expected-publication
```

The restore command refuses an existing target. Validate the result in isolated storage with mail and outbound jobs held until the operator approves the recovery. If a recovery point predates account changes, reconcile deleted or suspended accounts, mailbox changes, revoked sessions and API tokens, and used login links and recovery codes. Check the restored mail budget against provider usage and rotate affected credentials or clear stale claims before reenabling mail. Promote only after the observed head and signature agree and no intervening signed generation was lost.

## Sources

- [Podman Quadlet and rootless user startup](https://docs.podman.io/en/stable/markdown/podman-systemd.unit.5.html)
- [Cloudflare Tunnel origin parameters](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)
- [Node SQLite online backup](https://nodejs.org/docs/latest-v22.x/api/sqlite.html)
- [Resend transactional limits](https://resend.com/pricing)
