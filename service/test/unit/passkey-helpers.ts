// The two ceremonies through the real routes, with the software authenticator of the fakes.
import type { CreationOptions, RequestOptions, SoftwareAuthenticator, Alg, Wrong } from '../fakes/software-authenticator';
import { Browser, type Harness } from './auth-helpers';

/** The options a ceremony page carries in its JSON data block. */
export function optionsOn<T>(page: string): T {
  const m = /<script type="application\/json" id="passkey-options">([^<]*)<\/script>/.exec(page);
  if (m === null) throw new Error(`no passkey options on the page: ${page.slice(0, 400)}`);
  return JSON.parse(m[1] as string) as T;
}

export const csrfOf = (b: Browser): string => b.cookie('__Host-csrf') as string;

export async function beginRegister(b: Browser): Promise<CreationOptions & Record<string, unknown>> {
  const res = await b.postForm('/account/passkeys/new', { csrf: csrfOf(b) });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`registration start answered ${res.status}: ${text.slice(0, 300)}`);
  return optionsOn(text);
}

export async function sendRegistration(b: Browser, response: string, label = 'Laptop'): Promise<Response> {
  return b.postForm('/account/passkeys', { csrf: csrfOf(b), response, label });
}

/** Registers a passkey for a signed-in browser; fails the test when the server refuses it. */
export async function addPasskey(b: Browser, authenticator: SoftwareAuthenticator, opts: { alg?: Alg; label?: string; wrong?: Wrong } = {}): Promise<void> {
  const options = await beginRegister(b);
  const res = await sendRegistration(b, await authenticator.create(options, opts.alg ?? -7, opts.wrong ?? {}), opts.label ?? 'Laptop');
  if (res.status !== 303) throw new Error(`registration answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

export async function beginSignIn(b: Browser): Promise<RequestOptions & Record<string, unknown>> {
  const csrf = await b.csrf('/signin');
  const res = await b.postForm('/auth/passkey/options', { csrf });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`sign-in start answered ${res.status}: ${text.slice(0, 300)}`);
  return optionsOn(text);
}

export async function sendAssertion(b: Browser, response: string): Promise<Response> {
  return b.postForm('/auth/passkey', { csrf: csrfOf(b), response });
}

/** A fresh browser that signs in with a passkey; returns the answer and the browser. */
export async function passkeySignIn(h: Harness, authenticator: SoftwareAuthenticator, wrong: Wrong = {}): Promise<{ res: Response; b: Browser }> {
  const b = new Browser(h);
  const options = await beginSignIn(b);
  return { res: await sendAssertion(b, await authenticator.get(options, wrong)), b };
}
