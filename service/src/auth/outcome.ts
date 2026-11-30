// The four outcomes of a provider callback (architecture 10.3) and the rules of linking (10.4), as ONE pure function with a table-driven test
// (10.8: every combination of known identity, purpose, verified, relay, matching address, setting, session and step-up has an expected outcome).
//
// An identity is linked in only two ways: from inside a signed-in account (with a recent sign-in), or by a provider-VERIFIED email. Never on an
// unverified email. Apple is linked only from inside a signed-in account (a relay address is not a mailbox, and Apple has no setting for it).
import type { ProviderId } from './providers/types';

export type RefuseReason =
  | 'account_unavailable' // the linked or matching account is suspended or deleted: ONE message for every method (10.4 rule 8)
  | 'identity_in_use' // purpose=link, and the identity belongs to another account
  | 'already_linked' // purpose=link, and it is this account's own identity
  | 'session_required' // purpose=link without a valid session
  | 'session_mismatch' // the session is not the account that started the link
  | 'step_up_required' // the sign-in is not recent enough
  | 'provider_already_linked'; // the account already has an identity of this provider (at most one each)

export interface OutcomeInput {
  provider: ProviderId;
  purpose: 'signin' | 'link';
  hasEmail: boolean;
  emailVerified: boolean;
  emailIsRelay: boolean;
  /** The account that owns this (provider, subject) already. */
  linked: { accountId: number; status: string } | null;
  /** The account id the `purpose=link` start sealed. */
  sealedAccountId: number | null;
  /** The valid session of the callback request. */
  session: { accountId: number; fresh: boolean } | null;
  /** The account whose address (by keyed hash) equals the provider's, looked up only for a verified, non-relay address. */
  emailAccount: { accountId: number; status: string; hasProviderIdentity: boolean } | null;
  /** `signin.link_by_verified_email.PROVIDER`. Ignored for Apple. */
  linkByEmailSetting: boolean;
  /** For purpose=link: the account already has an identity of this provider. */
  sessionAccountHasProvider: boolean;
}

export type Outcome =
  | { kind: 'signin'; accountId: number }
  | { kind: 'link'; accountId: number }
  | { kind: 'link_by_email'; accountId: number }
  | { kind: 'signup' }
  | { kind: 'refuse'; reason: RefuseReason };

const refuse = (reason: RefuseReason): Outcome => ({ kind: 'refuse', reason });

export function decideOutcome(i: OutcomeInput): Outcome {
  // 1. the pair is already linked
  if (i.linked !== null) {
    if (i.linked.status !== 'active') return refuse('account_unavailable');
    if (i.purpose === 'signin') return { kind: 'signin', accountId: i.linked.accountId };
    return i.session !== null && i.linked.accountId === i.session.accountId ? refuse('already_linked') : refuse('identity_in_use');
  }
  // 2. not linked, from inside a signed-in account
  if (i.purpose === 'link') {
    if (i.session === null || i.sealedAccountId === null) return refuse('session_required');
    if (i.session.accountId !== i.sealedAccountId) return refuse('session_mismatch');
    if (!i.session.fresh) return refuse('step_up_required');
    if (i.sessionAccountHasProvider) return refuse('provider_already_linked');
    return { kind: 'link', accountId: i.session.accountId };
  }
  // 3. not linked, a sign-in: link by a provider-verified address, only when every condition holds
  if (i.provider !== 'apple' && i.hasEmail && i.emailVerified && !i.emailIsRelay && i.emailAccount !== null && i.linkByEmailSetting) {
    if (i.emailAccount.status !== 'active') return refuse('account_unavailable');
    if (i.emailAccount.hasProviderIdentity) return refuse('provider_already_linked');
    return { kind: 'link_by_email', accountId: i.emailAccount.accountId };
  }
  // 4. anything else: sign-up (which asks for a verified mailbox before an account exists)
  return { kind: 'signup' };
}
