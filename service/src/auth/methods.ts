// "Never remove the last sign-in method" (architecture 10.4 rule 5). One pure function decides, with a table-driven test.
// The methods that COUNT are: each passkey, each linked provider identity, and the email link while the account has a verified address
// (and has not switched the email link off: that switch is not built, open question 27, so it is always on).
import type { ProviderId } from './providers/types';

export type MethodRef = { kind: 'passkey'; id: number } | { kind: 'provider'; provider: ProviderId } | { kind: 'email' };

export interface MethodState {
  /** Ids of the account's passkeys. */
  passkeys: readonly number[];
  /** The providers the account has an identity for. */
  providers: readonly ProviderId[];
  /** The account has a verified address (the email link works). */
  emailVerified: boolean;
  /** The email link is switched on for sign-in (always true until open question 27 is decided). */
  emailLinkOn: boolean;
}

export function methodCount(state: MethodState): number {
  return state.passkeys.length + state.providers.length + (state.emailVerified && state.emailLinkOn ? 1 : 0);
}

/** How many working methods the account has left if `removal` is removed (a method the account does not have removes nothing). */
export function methodsAfterRemoval(state: MethodState, removal: MethodRef): number {
  switch (removal.kind) {
    case 'passkey':
      return methodCount({ ...state, passkeys: state.passkeys.filter((p) => p !== removal.id) });
    case 'provider':
      return methodCount({ ...state, providers: state.providers.filter((p) => p !== removal.provider) });
    case 'email':
      return methodCount({ ...state, emailLinkOn: false });
  }
}

/** True when the removal may go ahead: at least one method is left afterwards. */
export function mayRemove(state: MethodState, removal: MethodRef): boolean {
  return methodsAfterRemoval(state, removal) >= 1;
}
