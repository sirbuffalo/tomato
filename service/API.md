# The registry API (`/api/v1/`)

This file is the contract that **stage 7** (the write API) builds and **stage 10** (the author's commands in the client) builds against. It is written from
`docs/seed-registry-architecture.md` section 7 (every row of that table is here), with the details section 7 leaves to the builder filled in as **proposals**.
`test/node/static/doc-agreement.test.ts` checks that every endpoint of section 7 is described below.

**Status: a draft, deliberately.** Section 2 of the architecture document says the paths and bodies of `/api/v1/` are **not promised** until the commands of
stage 10 are released ("freeze less than more", D169a). What a *command* may rely on, and what is only the builder's proposal, is marked on each endpoint:
**[fixed by the document]** is a decision of section 7; **[proposal]** is this file's reading, for stage 7 and 10 to confirm or change (and to fix here when they do).
Numbers are never written here: every limit is a **setting** (`src/settings.ts`), named in the "Limits" column; a client learns a limit from the error the
service answers, not from a number it knows. **Numbers inside the JSON examples are illustrations, not defaults.**

## Conventions **[fixed by the document]** unless marked

- **JSON over https**, `Content-Type: application/json; charset=utf-8` both ways; request bodies are limited by the setting `api_max_body_bytes` **[proposal]**
  (`413 body_too_large`). Times are Unix seconds (UTC); ids that leave the server are random strings, never row numbers.
- **Authentication.** `Authorization: Bearer tsd_...` (an API token; scopes `publish`, `yank`, `names`, `read-account`, and an optional list of seeds it is limited to),
  or the website's session cookie (`__Host-session`, `HttpOnly`, `Secure`, `SameSite=Lax`) **plus** an `X-CSRF-Token` header **[proposal: the header's name]**.
  A token is never accepted in a query string. "none" in the tables below means the endpoint works with no credential.
- **Idempotency.** Stage 7 registry writes (`POST`, `PUT`, `DELETE`) accept an `Idempotency-Key` header (1 to 128 characters of `[A-Za-z0-9._-]`), remembered for the setting
  `idempotency_ttl_s` (default 24 hours). The same caller and key with the same method, path, query, content type and body **replays the successful acknowledgement** with `Idempotent-Replayed: true`.
  A different request using a live key returns `422 idempotency_key_reused`. A concurrent retry may receive `409 write_in_progress` and retry with the same key.
  Validation and rate-limit failures can be retried. A new Turnstile token changes the request body, so use a fresh key after a refused or expired challenge.
  Account tokens and device-login credentials use the separate one-time response rules below.
- **Git supplies publication pins.** Registration and source moves take only repository pointers. Existing versions and unseen-version asks may select a version by name. The registry reads the version, commit, tree and hash it records from Git (architecture section 9).
- **The human check.** "Human check: yes" means the one function of architecture section 11.1 (`requireHuman`). A web form sends Turnstile's token in the form field
  `cf-turnstile-response`; a command-line client sends the solved proof of work in the header `Pow-Solution` **[proposal: the header's name]**, having fetched the challenge from
  `GET /api/v1/challenge`. A refusal is `403 human_check_failed` (below).
- **Rate limits** answer `429 rate_limited` with a `Retry-After` header (seconds) and `retry_after` in the body. The numbers are the settings named `rate.*`.
- **Caching.** Every `/api/v1/` answer is `Cache-Control: no-store`, except public catalog, status and dependents responses. These have a short cache lifetime set by `seed_status_cache_s`. Signed-in status responses and owner diagnostics are private.

### The error shape **[fixed by the document]**

```json
{"error": "CODE", "message": "A sentence for a person; it may change.", "...": "extra fields of that code"}
```

The **code is stable** and a command prints its own line from it; the message is for people. Unknown extra fields must be ignored.

### Error codes **[proposal: the list; the shape is fixed]**

| HTTP | Code | When | Extra fields |
| ---: | --- | --- | --- |
| 400 | `bad_request` | the body is not JSON, or a field is missing or of the wrong type | `fields`: the names |
| 400 | `bad_path` | a malformed percent escape in the path | |
| 400 | `invalid_name` | a username or seed name that breaks design 1.2 | `reason` |
| 400 | `invalid_version` | a version string that is not `MAJOR.MINOR.PATCH` or `-pre.N` | |
| 400 | `bad_git_url` | a URL the registry will not read (architecture 9.1: https only, public DNS name, no IP literal, no port, no user-info) | `reason` |
| 401 | `unauthorized` | no token, or a token that is unknown, expired or revoked | |
| 403 | `forbidden` | the token lacks the scope, is limited to other seeds, or the caller is not the owner | `needs`: the scope |
| 403 | `session_required` | `/api/v1/tokens`: a token cannot make a token | |
| 403 | `csrf_failed` | a state-changing call of a session with no, or a wrong, CSRF value (the cookie `__Host-csrf` and the header `X-CSRF-Token` must match, and hash to the session's) **[stage 5]** | `reason`: `missing`, `mismatch`, `origin` |
| 403 | `step_up_required` | a change that needs a sign-in within the last `signin.stepup_s` (linking or unlinking a method, deleting the account) **[stage 5]** | |
| 400 | `authorization_pending`, `slow_down`, `expired_token`, `access_denied` | device login, as RFC 8628 (below) **[stage 5]** | `slow_down` carries the new `interval` |
| 409 | `account_has_seeds`, `last_method`, `username_unavailable` | an account with a listed seed cannot be deleted; the last sign-in method cannot be removed; the username was taken meanwhile **[stage 5]** | |
| 403 | `human_check_failed` | the human check refused: `reason` is `missing`, `invalid`, `expired`, `replayed` | `reason`, `challenge` (when the client may try again) |
| 403 | `package_cap_reached` | listing past the cap of seeds (architecture 11.5) | `cap`, `used`, `verify_url` |
| 404 | `log_proof_not_found` | a malformed proof range or a size outside the published log | |
| 503 | `log_proof_limit` | a proof exceeds the configured R2 tile budget | |
| 404 | `not_found` | no such route (also an unknown seed or version) | |
| 405 | `method_not_allowed` | known path, wrong method | the `Allow` header |
| 409 | `seed_exists` | `OWNER/name` is already listed | |
| 409 | `name_taken` | a short name is held or requested by another | |
| 409 | `seed_has_versions` | `DELETE` of a seed with a listed version: yank it instead | |
| 409 | `source_move_refused` | `PUT .../source`: a recorded version's tag is missing or at another commit at the new location | `versions`: the ones that disagree |
| 409 | `already_yanked`, `not_yanked` | a yank of a yanked version; an undo of a version that is not yanked | |
| 409 | `write_in_progress` | a request with the same key is still in progress | `Retry-After` when available |
| 503 | `idempotency_full`, `pow_full` | the bounded write-receipt or solved-challenge table is full | |
| 409 | `verification_open` | a verification request is already open for the account | |
| 413 | `body_too_large` | the body is over `api_max_body_bytes` | |
| 422 | `idempotency_key_reused` | the key was used with another body | |
| 429 | `rate_limited` | a limit of section 11.4 or the table below | `retry_after` |
| 429 | `token_limit_reached` | the account already holds the most tokens it may (`tokens_per_account`) | |
| 500 | `internal` | an unexpected failure; nothing is leaked | |
| 503 | `human_check_unavailable` | Turnstile could not be reached: sign-up and listing **fail closed**, "try again" | |
| 503 | `service_unavailable` | maintenance or a dependency is down | `retry_after` |

The tag and verification **reason codes** that `GET` calls return (architecture 4.4, 8.2, 9.3): `manifest_name_mismatch`, `manifest_version_mismatch`, `not_a_seed`,
`host_unavailable`, `host_unsupported`, `bad_tree`, `not_text`, `too_many_tags`, `response_too_large`, `unreachable`, `skipped_backfill`, `conflict`, and (stage 2) `manifest_invalid`, `unregistered_dependency`, `bad_modules`, `secret_in_tree`, `tag_not_a_commit`, `seed_too_large_to_verify` (a limit of the verifier, not of the seed), `manifest_too_large`, `manifest_field_too_long`, `too_many_dependencies`, `too_many_modules`, `too_many_targets`, `version_limit_reached`. They are **codes, never free text from a git host**.

## Endpoints

The numbers in the first column are the rows of the table in architecture section 7, in order.

### Seeds

#### `GET /api/v1/seeds`: public catalog

Public. Returns `{"seeds":[{"seed":"dave/thing","owner":{"username":"dave","verified":false},"latest":"1.2.0","description":null,"license":null,"health":"ok","short_name":null}],"next":null}`.
It lists active seeds with at least one installable version in the signed head. Catalog, latest release and dependents apply yank changes after the respective log event is signed. Per-version details show the current recorded yank state. It sorts by owner then seed name key (hyphens sort as underscores).
`q` matches a case-insensitive substring of `owner/name`. Follow the opaque `next` cursor with `after` and the same `q`; `limit` is clamped to `page_size_max`.

#### 1. `POST /api/v1/seeds`: list a seed
- **Auth:** token with scope `publish`, or a session. A verified email is required. **Human check: yes** (purpose `list_seed`).
- **Request:** `{"name": "thing", "git": "https://host/dave/thing", "subdir": "optional/path", "read": "https://host/dave/thing"}`. `name` is the seed's name under the token's account (design 1.2; the command takes it from the local `tomato.toml`, the registry checks it again at the first version). `git` is what clients fetch; `read` is an https URL the registry reads and is optional when `git` is HTTPS. An HTTPS `git` and an explicit `read` must normalize to the same URL. A public `ssh://` client pointer requires a separate public HTTPS `read`. `subdir` is relative and cannot contain `.`, `..`, or `.git`.
- **Does:** lists `OWNER/name` where OWNER is the account's username; checks the name rules, the URL rules, **the account's seed cap**; queues the initial tag read (architecture section 8). The scheduled poll can recover an initial queue failure. The seed is `pending` until a version is recorded.
- **Response:** `202` `{"seed": "dave/thing", "status": "pending", "status_url": "/api/v1/seeds/dave/thing"}`
- **Errors:** `bad_request`, `invalid_name`, `bad_git_url`, `unauthorized`, `forbidden`, `human_check_failed`, `human_check_unavailable`, `package_cap_reached`, `seed_exists`, `rate_limited`.
- **Limits (settings):** `rate.list_seed_per_account_per_day`, `rate.list_seed_per_ip_per_day`, `package_cap` / `verified_cap`.

#### 2. `POST /api/v1/seeds/OWNER/NAME/refresh`: read the tags now
- **Auth:** token with scope `publish`, and the owner. Human check: no.
- **Request:** no body. **Response:** `202` `{"status_url": "/api/v1/seeds/OWNER/NAME"}`.
- **Errors:** `unauthorized`, `forbidden`, `not_found`, `rate_limited` (the floor between two reads of one seed, `refresh_cooldown_s`, applies to everyone's triggers).
- **Limits:** `refresh_cooldown_s`, `rate.refresh_per_account_per_hour`.

#### 3. `POST /api/v1/ask`: a user asks for a version the index does not have
- **Auth:** **none.** Human check: no (rate limit only).
- **Request:** `{"seed": "dave/thing", "version": "1.2.0"}`.
- **Does:** if the seed is listed and the version string is valid, queues a read of that repository at once. If the version's tag is already known it answers from D1: `rejected` with the reason; `skipped_backfill` is verified now.
- **Response:** `202` `{"seed": "dave/thing", "version": "1.2.0", "status": "pending", "status_url": "/api/v1/seeds/dave/thing/versions/1.2.0"}`; or `200` with the version's current status (as call 4b) when nothing needs reading.
- **Errors:** `bad_request`, `invalid_version`, `not_found` (the seed is not listed), `rate_limited`.
- **Limits:** one read per seed per `refresh_cooldown_s` **for everyone**; `rate.ask_per_ip_per_hour`.

#### 4a. `GET /api/v1/seeds/OWNER/NAME`: the seed's state
- **Auth:** none. **Response:** `200`
  ```json
  {"seed": "dave/thing", "status": "pending|active|suspended|withdrawn|taken_down",
   "git": "https://...", "read": "https://...", "subdir": null,
   "first_listed_at": 1700000000, "last_poll_at": 1700000100,
   "flags": ["too_many_tags", "unreachable"],
   "tags": [{"tag": "v1.2.0", "version": "1.2.0", "state": "recorded", "reason": null}],
   "index_serial": 1042}
  ```
  The example shows owner diagnostics. A session or publish/read-account bearer for the owner can see all tag states and reasons, health failures, and bounded notice summaries. Public responses show recorded tags, last successful check, and public health and yank information. A withdrawn seed is visible to its owner. A taken-down seed returns only `{seed,status:"taken_down",kind}`, where kind is `legal`, `abuse`, or null for a legacy row without a log leaf.
  `flags` and `reason` are the codes above. `state` is one of `seen`, `verifying`, `retry`, `recorded`, `rejected`, `skipped_backfill`, `conflict`; `index_serial` is the current signed serial if it includes any version of this seed, or `null` before the first version is published. `latest` and `latest_version` select an indexed, non-yanked release.
- **Errors:** `not_found`, `rate_limited`. May be cached for a few seconds.

#### 4b. `GET /api/v1/seeds/OWNER/NAME/versions/V`: one version's status
- **Auth:** none. **Response:** `200` `{"seed": "dave/thing", "version": "1.2.0", "status": "pending|listed|rejected|skipped_backfill", "reason": null, "tag": "v1.2.0", "yanked": false, "index_serial": 1042}`. `listed` carries `index_serial`: the serial that includes the version, so a client may fetch the head again until its serial is at least that.
- **Errors:** `invalid_version`, `not_found`. For an active or pending seed, a valid but unseen version returns `pending` so clients can poll its status URL. A recorded version can have `index_serial: null` while signing is pending.
- **Seed detail** also includes `short_name`, `description`, `license`, `latest` (a string or null), `owner: {username, verified, created_at}`, `install`, `page_text`, `dependents_count`, `test_only_count`, `last_release_at`, `last_ok_poll_at`, `health`, `unreachable_since` and `refreshing`.
  `versions` carries summaries sorted with stable versions first, newest first within each group. Use the returned `versions_next` string in `versions_after` and optionally `limit`.
- A **version summary** carries `version`, `tag`, `pre`, `published_at`, `listed_at`, `commit`, the Git `tree` pin, optional `hash`, `yanked`, `yank` (null or `{kind,reason,by}`), `tag_moved`, `moved_at` and `index_serial`. A version detail response and seed detail's `latest_version` also carry `description`, `license`, `notes`, `notes_source`, `tomato_min`, `modules`, `targets`, `requires`, `requires_test` and `page_text` (null or `{markdown,source,truncated}`). The website renders the Markdown inertly in stage 9.
- Public metadata and the signed index can advance at different times. Confirm publication with a non-null `index_serial`. GET of a stale active seed or version can queue a background Git refresh; HEAD only reads.

#### 4c. `GET /api/v1/seeds/OWNER/NAME/dependents` (`?after=CURSOR`): the "used by" list
- **Auth:** none. **Response:** `200` `{"seed": "dave/thing", "count": 12, "test_only_count": 3, "dependents": [{"seed": "acme/json5", "version": "1.4.0", "kind": "seeds"}], "next": "CURSOR|null"}`. Only listed seeds count, from the latest listed version of each (28.1); paged by the opaque cursor `after`. Not promised.
- **Errors:** `bad_request` (a cursor that does not parse), `not_found`, `rate_limited`. May be cached for a few seconds.

#### 5. `PUT /api/v1/seeds/OWNER/NAME/source`: a new location
- **Auth:** token with scope `publish`, and the owner. Human check: no.
- **Request:** `{"git": "https://...", "subdir": "optional", "read": "https://..."}` (the same fields and rules as call 1).
- **Does:** **allowed only if** every recorded version's tag is found at the new location with the same commit (and so the same tree and, where recorded, the same hash): a move can never swap content. With recorded versions, the seed folder stays fixed. Omitting `subdir` on a move preserves it.
- **Response:** `200` `{"seed": "dave/thing", "git": "...", "read": "...", "subdir": null}`. **Errors:** `bad_request`, `bad_git_url`, `unauthorized`, `forbidden`, `not_found`, `source_move_refused`, `rate_limited`.
- **Limits:** `rate.source_change_per_seed_per_day`.

#### 6. `DELETE /api/v1/seeds/OWNER/NAME`: withdraw a seed that never reached the index
- **Auth:** token with scope `publish`, and the owner. **Response:** `200` `{"seed": "dave/thing", "status": "withdrawn"}`.
- **Does:** only a seed with **no listed version**. A seed with versions is yanked, not deleted. **Errors:** `unauthorized`, `forbidden`, `not_found`, `seed_has_versions`.

#### 7. `POST /api/v1/seeds/OWNER/NAME/versions/V/yank` and `DELETE /api/v1/seeds/OWNER/NAME/versions/V/yank`: the owner's yank and its undoing
- **Auth:** token with scope `yank`, and the owner. Human check: no.
- **Request (POST):** `{"kind": "bug|security|malware", "reason": "short text"}`. `DELETE` has no body. (`reason` is stored; it is a person's text, length capped.)
- **Response:** `200` `{"seed": "dave/thing", "version": "1.2.0", "yanked": true}` (`false` after the `DELETE`). A yank **hides**; it never edits or deletes a recorded version, and never stops a locked build.
- **Errors:** `bad_request`, `invalid_version`, `unauthorized`, `forbidden`, `not_found`, `already_yanked`, `not_yanked`, `rate_limited`.
- **Limits:** `rate.yank_per_account_per_day`.

### Short names

#### 8. `POST /api/v1/names`, `GET /api/v1/names`, `DELETE /api/v1/names`: short names (design 18.9)
- **Auth:** token with scope `names`. Human check: no.
- **`POST` request:** `{"seed": "dave/thing", "name": "thing"}`. **Response:** `202` `{"id": "RANDOM", "seed": "dave/thing", "name": "thing", "status": "open"}`. A reviewer decides; the owner is told by mail.
- **`GET`:** `200` `{"names": [{"id": "...", "seed": "...", "name": "...", "status": "open|granted|declined|released", "reason": null}]}`.
- **`DELETE /api/v1/names?id=ID`:** withdraws an open request or releases a granted name (held 90 days after release, design 18.9). **Response:** `200` `{"id": "...", "status": "released"}` **[proposal: `id` in the query]**.
- **Errors:** `bad_request`, `invalid_name`, `unauthorized`, `forbidden`, `not_found`, `name_taken`, `rate_limited`.
- **Limits:** `rate.name_requests_open_per_account`.

### Verification, reports

#### 9. `POST /api/v1/verification`: a request for manual verification (past the cap)
- **Auth:** a session, or a token with scope `read-account`. **Human check: yes** (purpose `verify_request`).
- **Request:** `{"kinds": ["profile", "domain", "email", "call", "id_offered"], "text": "optional", "links": ["https://..."]}`. **There is no file or image field, and the service never stores one** (architecture 11.5).
- **Response:** `202` `{"id": "RANDOM", "status": "open"}`; for `domain` the answer also carries `"domain_challenge": "STRING"` to place at `https://DOMAIN/.well-known/tomato-seeds-verification` **[proposal]**.
- **Errors:** `bad_request`, `unauthorized`, `human_check_failed`, `human_check_unavailable`, `verification_open`, `rate_limited`.
- **Limits:** `rate.verification_open_per_account`.

#### 10. `POST /api/v1/reports`: a report (design 17.10)
- **Auth:** none. **Human check: yes** (purpose `report`).
- **Request:** `{"seed": "dave/thing", "version": "1.2.0", "kind": "malware|secret|lookalike|legal|other", "text": "...", "contact": "optional"}` (`version` optional; `text` and `contact` are length capped; the contact is private).
- **Response:** `202` `{"id": "RANDOM", "status": "open"}`. **Errors:** `bad_request`, `not_found`, `human_check_failed`, `human_check_unavailable`, `rate_limited`.
- **Limits:** `rate.report_per_ip_per_day`.

### Proof of work

#### 11. `GET /api/v1/challenge?purpose=P`: a proof-of-work challenge (architecture 11.3)
- **Auth:** none. `purpose` is one of `signup`, `login_link`, `list_seed`, `verify_request`, `report`.
- **Response:** `200` `{"algorithm": "SHA-256", "challenge": "HEX", "salt": "STRING WITH EXPIRY AND PURPOSE", "maxnumber": 50000, "signature": "HEX"}`. The server stores nothing; the client finds `n` such that `SHA-256(salt + n)` equals `challenge` and sends `{salt, challenge, number, signature}` (base64url JSON) in `Pow-Solution`. A solved challenge works once.
- **Errors:** `bad_request`, `rate_limited`. **Limits:** `pow.maxnumber`, `pow.ttl_s`, `rate.challenge_per_ip_per_hour`. (`maxnumber` is a number the **server** states in the answer; the client never assumes it.)

### Device login (design 1.3, section 10; the shape of RFC 8628)

#### 12a. `POST /api/v1/device`: start
- **Auth:** none. Human check: no. **Request:** `{"scopes": ["publish", "yank"], "label": "optional name of the machine"}`.
- **Response:** `200` `{"device_code": "SECRET", "user_code": "BCDF-GH2K", "verification_uri": "https://seeds.tomatolang.com/device", "expires_in": 600, "interval": 5}` (the `expires_in` and `interval` are the server's; a client uses what it is told). The user approves the named scopes in a signed-in browser.
- **Errors:** `bad_request`, `rate_limited`. **Limits:** `rate.device_per_ip_per_hour`.

#### 12b. `POST /api/v1/device/token`: poll for the token
- **Auth:** none. **Request:** `{"device_code": "SECRET"}`.
- **Response:** `200` `{"token": "tsd_...", "prefix": "tsd_AB12", "scopes": ["publish"], "expires_at": 1730000000}`: **shown once**; stored only as a SHA-256 hash.
- **Errors (HTTP 400, as RFC 8628):** `authorization_pending` (keep polling at `interval`), `slow_down` (carries the new `interval`), `expired_token`, `access_denied`; and `rate_limited`.

### Tokens (session only: a token cannot make a token)

#### 13. `GET /api/v1/tokens`, `POST /api/v1/tokens`, `DELETE /api/v1/tokens`
- **Auth:** **a session only** (+ CSRF). A bearer token is refused with `403 session_required`.
- **`GET`:** `200` `{"tokens": [{"id": "RANDOM", "prefix": "tsd_AB12", "label": "...", "scopes": ["publish"], "seeds": null, "created_at": 0, "expires_at": 0, "last_used_at": null}]}` (no IP, no user agent, never the token).
- **`POST`:** `{"label": "ci", "scopes": ["publish"], "seeds": ["dave/thing"], "ttl_days": 365}` **[proposal: fields]** -> `201` the same object plus `"token": "tsd_..."` **shown once**. `ttl_days` defaults to `token_default_ttl_days` and may not exceed `token_max_ttl_days`.
- **`DELETE /api/v1/tokens?id=ID`:** revokes. **Response:** `200` `{"id": "...", "revoked": true}`.
- **Errors:** `bad_request`, `unauthorized`, `session_required`, `not_found`, `token_limit_reached`, `rate_limited`. **Limits:** `tokens_per_account`.

### The account

#### 14. `GET /api/v1/me`
- **Auth:** token with scope `read-account` (or a session). **Response:** `200`
  ```json
  {"username": "dave", "status": "active", "verified": false,
   "cap": {"limit": 25, "used": 3},
   "seeds": [{"seed": "dave/thing", "status": "active", "versions": 4, "flags": []}]}
  ```
  `after` and `limit` page the seed list, with a `next` cursor when more remain. The response omits the email address. A seed-scoped token cannot read the whole account.
- **Errors:** `unauthorized`, `forbidden`, `rate_limited`.

## Not in this API

Account creation, sign-in, passkeys, recovery, the device approval page, the seed pages and forms, and `/admin` are **website routes** (server-rendered HTML), not part of what a
command-line tool needs. **The website routes stage 5 built** (each is declared in `src/routes/auth.ts` with its auth, CSRF mode and rate limits): `GET/POST /signup`, `GET/POST /signin`,
`GET/POST /auth/link` (the emailed link: a GET shows a button, the POST uses the token), `GET /account`, `POST /signout`, `POST /account/delete`, `POST /account/notices`,
`POST /account/methods/unlink`, `GET /auth/PROVIDER/start` (a sign-in) and `POST /auth/PROVIDER/start` (connecting a method), `GET /auth/PROVIDER/callback` (`POST` for Apple) and
`GET /auth/apple/continue`, `GET/POST /auth/signup/provider`, `GET/POST /device`, and `GET /.well-known/apple-developer-domain-association.txt`.
The account website also serves passkey registration, sign-in and removal forms, `GET/POST /signin/recovery` for a one-use code, and `POST /account/recovery-codes` for a new code set.
`POST /account/email` asks to change the address, `GET/POST /account/email/confirm` proves the new mailbox in a session of that account, and `POST /account/email/cancel` vetoes the pending change.
`GET/POST /account/recovery/confirm` proves a replacement mailbox without signing the recipient in. `POST /account/recovery/cancel` is the signed-in owner's veto during a reviewer recovery's waiting period. A provider that is off or misconfigured has no route (404). `/index/*` (the signed index) and `/healthz` are outside `/api/v1/`. `GET /healthz` answers `200 {"ok": true, "service": "tomato-seed-registry", "environment": "..."}`, reads no binding and is never cached.

## Public index reads

The Worker serves the signed index under `/index/`. The mutable head, its signature and the current checkpoint support `If-None-Match` and return `304` when the representation matches. Pieces, archived heads, log tiles and proofs are immutable. The cache policy is set by `index_cache_head_s`, `index_cache_stale_s` and `index_cache_immutable_s`.

- `GET /index/log/proof/inclusion/SIZE/INDEX` returns TOML with `format`, `kind`, `size`, `index` and a hexadecimal hash `path`.
- `GET /index/log/proof/consistency/OLD/NEW` returns TOML with `format`, `kind`, `old`, `new` and `path`.
- Static files, proof cache hits and invalid ranges bypass D1. On valid proof cache misses, `rate.log_proof_per_ip_per_hour` applies with `log_proof_window_s`. Its keyed counters contain no raw IP. Each proof reads at most `log_proof_max_tiles` distinct tiles.
