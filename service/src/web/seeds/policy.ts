// Website copy based on architecture section 16 and the launch listing rules in design sections 17–18.
import { RELEASE_RULES } from '../../rules/review';
import { esc } from '../html';
import type { SettingValue } from '../../settings';

export const PRIVACY_ROWS = [
  ['Username', 'Your username, account creation date and ownership pin identify the seed owner. The username stays reserved after account deletion.'],
  ['Email address', 'We use your address and its keyed hash for sign-in links, notices and replies. We keep addresses out of the public index, audit details, public reports and error messages. Deletion clears the address and retains its keyed hash with the reserved username.'],
  ['Passkey', 'We store a public key and credential identifier. Recovery codes, API tokens, session identifiers, email-link tokens and device codes are stored as hashes.'],
  ['Pending address change', 'A pending change uses an encrypted replacement address, its keyed hash, a one-use link hash and dates to verify the mailbox and handle cancellation.'],
  ['Reviewer recovery', 'Recovery uses pending dates, an encrypted replacement address and keyed hash when needed, a one-use link hash and the confirmation time. We retain the actor, dates, outcome and a short audit note.'],
  ['WebAuthn user handle', 'A random identifier separate from your username and email ties a passkey to its account.'],
  ['Provider identity', 'If you choose a sign-in provider, we store its stable identifier and the verified email it supplies.'],
  ['Notices sent', 'We record the notice kind, subject and time. The repository-check schedule uses the last time a seed was viewed, without a visitor identifier.'],
  ['IP address', 'The registry stores keyed, rotating hashes for rate limits and abuse controls. Cloudflare handles your request and can see your IP address.'],
  ['Verification request', 'Reviewers receive the text, link and verification methods you offer.'],
  ['Who verified, how, when', 'We keep the review decision, its date and a short note so we can account for the decision.'],
  ['ID images, ID numbers, scans, call recordings', 'The registry does not accept or store identity documents, identity numbers, scans or recordings.'],
  ['Reports', 'Registry reviewers receive the report details and any optional contact you provide.'],
  ['Audit log', 'The registry records the actor, action, target and reason for account, moderation and settings actions.'],
  ['From a git repository', 'The registry publishes commit dates, manifest metadata, version identifiers, release notes and bounded documentation from the Seed or README file. Annotated tag notes have address-shaped text removed.'],
  ['Not stored from git', 'We exclude commit messages and the names and addresses of Git authors, committers and taggers. Seed code stays in Git.'],
  ['Tokens', 'The last-used time lets you identify idle API tokens. It has no associated client IP or user agent.'],
] as const;

const MAIL_PROVIDERS = new Map([
  ['cloudflare', 'Cloudflare Email Service'], ['resend', 'Resend'], ['ses', 'Amazon SES'],
]);

export function privacyPage(effectiveDate: string, providers: string[], mailProvider: SettingValue<'mail.provider'>): string {
  const mail = MAIL_PROVIDERS.get(mailProvider);
  return `<section class="detail-heading"><h1>Privacy</h1><p class="lead">Tomato Seeds is operated by Davis McDowell. Contact <a href="mailto:support@tomatolang.com">support@tomatolang.com</a>.</p>
<p>${effectiveDate ? 'Effective ' + esc(effectiveDate) + '.' : 'Effective when the public registry launches.'}</p></section>
<div class="stack narrow"><section class="panel"><h2>Data the registry handles</h2>
<dl>${PRIVACY_ROWS.map(([data, text]) => `<div><dt>${esc(data)}</dt><dd>${esc(text)}</dd></div>`).join('')}</dl></section>
<section class="panel"><h2>Hosting, mail and sign-in</h2>
<p>Tomato Seeds runs on a self-hosted server behind Cloudflare Tunnel. Cloudflare Turnstile checks signup, submission and other protected forms.</p>
${mail === undefined ? '' : `<p>${mail} delivers account mail and receives the delivery address and message.</p>`}
${providers.length ? `<p>Optional sign-in providers currently offered are ${esc(providers.join(', '))}. A provider sees the sign-in when you select it.</p>` : ''}
<p>Session, form protection and sign-in cookies support your account. The registry does not track installs or count downloads.</p></section>
<section class="panel"><h2>Access and deletion</h2>
<p>Email support to ask what the registry has stored about you. You can delete the account from account settings if none of its seeds have a recorded version, are suspended or have been taken down. Account deletion clears the address and credentials. Published usernames and seed pointers remain in the signed index and its mirrors.</p></section></div>`;
}

export const POLICY_PAGE = `<section class="detail-heading"><h1>Listing policy</h1><p class="lead">Anyone with a free account and a verified email address can submit a seed.</p></section>
<div class="stack narrow"><section class="panel"><h2>Listing a seed</h2>
<p>Register a public Git repository and publish a version tag. The tag and its <code>tomato.toml</code> must agree on the registered seed name and version. Versions that pass the registry’s structural checks appear after they reach the signed index.</p>
<p>Publishing, browsing and installing seeds are free. Manual verification is available for accounts that need to request more seed slots.</p></section>
<section class="panel"><h2>Versions and names</h2>
<p>Every recorded version keeps its original commit. Correct a release by publishing a new version. A yank hides a version from new resolution while existing locks keep the version they pinned.</p>
<p>Publish under your username. A reviewer can grant a separate short name to a seed already in the index.</p></section>
<section class="panel"><h2>Release checks</h2>
<ul>${Object.entries(RELEASE_RULES).map(([id, rule]) => `<li id="${id}">${esc(rule)}</li>`).join('')}</ul>
<p>Reviewers can consult automated advice based on these checks. A person makes moderation decisions. These checks do not establish that code is safe to run.</p></section>
<section class="panel"><h2>Reporting problems</h2>
<p>Reviewers can act on reports of malware, exposed secrets, lookalike names or legal issues. <a href="/report">Report a seed</a> or contact <a href="mailto:support@tomatolang.com">support@tomatolang.com</a>.</p></section></div>`;
