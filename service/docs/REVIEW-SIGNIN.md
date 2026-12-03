# Seeds sign-in code review

This is the reading guide for the second human review required by [architecture §25.4](../../docs/seed-registry-architecture.md#254-a-second-human-reviews-the-sign-in-code-before-launch). Davis chooses the reviewer. The email flow, passkeys and mail notices have private rehearsal evidence in the [Biggie runbook](../origin/README.md). The code review and the independent [whole-service audit](../../docs/seed-registry-architecture.md#253-the-audit-stage-stage-14-the-last-agent-task) each have their own sign-off.

The reading list uses the privately rehearsed `b4389eef` revision for orientation, with approximate line counts. Review the intended release revision and check any changes to these paths before signing off. Optional providers are off for initial launch. Review the guards and account linking code that determine what would happen if enabled.

## Read in this order

1. **Email links and mail** · [auth routes](../src/routes/auth.ts) (490 lines), [link issuance and consumption](../src/auth/links.ts) (220), [account lookup](../src/auth/accounts.ts) (130), [outbox](../src/mail/outbox.ts) (150).
   - Do the signup and sign-in forms give the same answer for known and unknown mailboxes?
   - Does the issued link address the normalized mailbox and confirm the username for the action being taken?
   - Does opening the link leave it unused until confirmation? Do expiry and single use hold when two requests redeem it together?
   - Does the outbox seal the link until delivery and erase it after delivery or terminal failure?
2. **Session and request boundary** · [session](../src/auth/session.ts) (150), [cookies](../src/web/cookies.ts) (40), [route guard](../src/routes/guard.ts) (280).
   - Does successful sign-in issue a fresh session with the intended cookie flags and expiry?
   - Does each authenticated write require the right session and CSRF token?
   - Do logout and revocation prevent further use, and do sensitive account changes require recent authentication?
3. **Passkeys and recovery codes** · [routes](../src/routes/passkeys.ts) (175), [passkeys](../src/auth/passkeys.ts) (255), [verification](../src/webauthn/verify.ts) (190), [recovery codes](../src/auth/recovery-codes.ts) (140).
   - Does verification bind the assertion to the intended challenge, origin and relying party and require user verification?
   - Do passkey removal and recovery code use preserve the account's intended access controls?
   - Do recovery codes remain single-use, and does replacement invalidate the old set?
4. **Provider sign-in and linking** · [provider flow](../src/auth/provider-flow.ts) (310), [provider adapters](../src/auth/providers), [method removal](../src/auth/methods.ts) (40).
   - Are unconfigured providers unavailable? Does each enabled callback check its state and the provider-specific identity proof?
   - Does linking require a signed-in account or the intended verified mailbox with no relay or address-variant shortcut?
   - Is the provider identity unique, and does removal preserve a usable sign-in method?
5. **Mailbox change and reviewer recovery** · [email change](../src/auth/email-change.ts) (180), [email change routes](../src/routes/account-email.ts) (75), [reviewer recovery](../src/auth/reviewer-recovery.ts) (230), [recovery routes](../src/routes/account-recovery.ts) (50).
   - Does changing an email require recent authentication and confirmation from the intended account and replacement mailbox?
   - Are the waiting periods, cancellation and notices enforced in the right order?
   - When recovery changes control of an account, are its old sign-in methods, sessions and tokens revoked together?
6. **API tokens and device login** · [account API routes](../src/routes/api-account.ts) (70), [tokens](../src/auth/tokens.ts) (185), [device login](../src/auth/device.ts) (145), [credential helpers](../src/auth/credentials.ts) (65).
   - Does device approval bind the requested scopes to the account and disclose the resulting credential once?
   - Do expiration and revocation apply to the credentials on later requests, with only hashes retained?
   - Do token scopes prevent a token from minting other tokens or operating on another account?

Use the [account tests](../test/unit) and the private rehearsal record as evidence while reading. Record your name, date, exact revision, findings for the areas above and the disposition of each finding. Keep mailbox addresses, tokens and live email contents out of the record.
