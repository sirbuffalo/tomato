// Helpers for the account tests: a harness that runs the REAL Worker code (handleFetch) with the fakes, and a tiny browser (a cookie jar) that
// speaks to it over https URLs. Nothing here reaches a network: the mailer, the human check, the providers' servers and the queue are fakes.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { handleFetch } from '../../src/app';
import { makeSvc, type Svc } from '../../src/auth/svc';
import type { Env } from '../../src/env';
import { memorySettings, type SettingKey } from '../../src/settings';
import { sendDueMail } from '../../src/mail/outbox';
import { fakeDeps } from '../fakes/deps';
import { FakeRandom } from '../fakes/fake-random';

let seedCounter = 0;

// PUBLIC TEST VALUES: made up for the tests, named TEST, and used nowhere else. Real secrets are Worker secrets (architecture 25.1).
export const TEST_SEAL_KEY = 'TEST-ONLY-seal-key-public-test-value-0123456789abcdef'; // public test value
export const TEST_EMAIL_HMAC_KEY = 'TEST-ONLY-email-hmac-key-public-test-value-0123456789'; // public test value
export const TEST_IP_HMAC_KEY = 'TEST-ONLY-ip-hmac-key-public-test-value-0123456789abc'; // public test value
export const ORIGIN = 'https://seeds.test';

export type Fakes = ReturnType<typeof fakeDeps>;

export interface Harness {
  f: Fakes;
  env: Env;
  settings: Record<string, unknown>;
  /** The raw exceptions the Worker logged by name only (a test failure shows them; production never would). */
  errors: unknown[];
  /** Runs one request through the Worker (and waits for what it left in waitUntil). */
  handle(request: Request): Promise<Response>;
  svc(): Promise<Svc>;
  /** Sends what is due in the outbox (the queue consumer's job). */
  drainMail(): Promise<void>;
}

export function harness(opts: { settings?: Partial<Record<SettingKey, unknown>> | Record<string, unknown>; secrets?: Partial<Env> } = {}): Harness {
  const settings: Record<string, unknown> = { site_origin: ORIGIN, ...(opts.settings ?? {}) };
  const f = fakeDeps(memorySettings(settings));
  // each harness draws its own random stream: the tests of a file share one database, and two harnesses must never make the same token
  f.random = new FakeRandom(1_000 + ++seedCounter * 7_919);
  f.deps.random = f.random;
  const errors: unknown[] = [];
  const realLog = f.deps.log.log.bind(f.deps.log);
  f.deps.log.log = (level, event, fields) => {
    if (fields !== undefined && fields.error instanceof Error) errors.push(fields.error);
    realLog(level, event, fields);
  };
  const extra: Record<string, unknown> = { SEAL_KEY: TEST_SEAL_KEY, EMAIL_HMAC_KEY: TEST_EMAIL_HMAC_KEY, IP_HMAC_KEY: TEST_IP_HMAC_KEY, ...(opts.secrets ?? {}) };
  const e = new Proxy(env as unknown as Env, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in extra) return extra[prop];
      return Reflect.get(target, prop, receiver);
    },
  });
  return {
    f,
    env: e,
    settings,
    errors,
    async handle(request) {
      const ctx = createExecutionContext();
      const res = await handleFetch(request, e, f.deps, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    },
    svc: () => makeSvc(e, f.deps),
    async drainMail() {
      await sendDueMail(await makeSvc(e, f.deps));
    },
  };
}

let ipCounter = 0;
/** A client address no other test browser has (so the per-IP limits of one test do not reach another). */
export function nextIp(): string {
  ipCounter++;
  return `198.51.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

/** A browser: a cookie jar, and a client address. It does not follow redirects (a test reads the Location). */
export class Browser {
  readonly jar = new Map<string, string>();
  constructor(
    readonly h: Harness,
    public ip = nextIp(),
  ) {}

  cookie(name: string): string | undefined {
    return this.jar.get(name);
  }

  private store(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair = '', ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const maxAge = attrs.map((a) => a.trim().toLowerCase()).find((a) => a.startsWith('max-age='));
      if (value === '' || maxAge === 'max-age=0') this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  async send(method: string, path: string, init: { form?: Record<string, string>; json?: unknown; headers?: Record<string, string>; noCookies?: boolean } = {}): Promise<Response> {
    const headers = new Headers({ 'cf-connecting-ip': this.ip, ...(init.headers ?? {}) });
    if (!init.noCookies && this.jar.size > 0) headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    let body: string | undefined;
    if (init.form !== undefined) {
      headers.set('content-type', 'application/x-www-form-urlencoded');
      body = new URLSearchParams(init.form).toString();
    } else if (init.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(init.json);
    }
    const res = await this.h.handle(new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body }) }));
    this.store(res);
    return res;
  }

  get(path: string, init: { headers?: Record<string, string>; noCookies?: boolean } = {}): Promise<Response> {
    return this.send('GET', path, init);
  }
  postForm(path: string, form: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
    return this.send('POST', path, { form, headers });
  }

  /** GETs a page and returns the CSRF value of its form (the cookie is stored by the jar). */
  async csrf(path: string): Promise<string> {
    const res = await this.get(path);
    const text = await res.text();
    const m = /name="csrf" value="([^"]+)"/.exec(text);
    if (m === null) throw new Error(`no CSRF field on ${path} (status ${res.status})`);
    return m[1] as string;
  }
}

const NAMES = [
  'marigold', 'sandpiper', 'quillfish', 'lanternfly', 'copperwing', 'driftwood', 'hazelnut', 'ironbark', 'juniperberry', 'kestrelcall',
  'moonbeam', 'nightjar', 'oakmoss', 'pebblebrook', 'quartzite', 'riverstone', 'saltmarsh', 'thistledown', 'umberfield', 'velvetleaf',
  'willowtree', 'yarrowroot', 'zephyrwind', 'amberglow', 'blackthorn', 'cedarwood', 'dandelion', 'elderflower', 'foxglove', 'goldfinch',
  'heatherbell', 'ivywall', 'jasminetea', 'kingfisher', 'lavenderfield', 'mulberrybush', 'nettlepatch', 'orchardgate', 'primrosepath', 'quincetree',
];
let nameCounter = 0;
/** A username no other test uses, and not within one edit of another one of these. */
export function uniqueName(): string {
  return NAMES[nameCounter++ % NAMES.length] + (nameCounter > NAMES.length ? 'x'.repeat(Math.floor(nameCounter / NAMES.length) * 3) : '');
}

let mailCounter = 0;
export function uniqueEmail(): string {
  return `person${++mailCounter}@mail.example.test`;
}

/** The recovery codes a page shows (the page after an account is made, and after a new set is asked for). */
export function codesOn(page: string): string[] {
  return [...page.matchAll(/<li><code>([A-Z2-7-]+)<\/code><\/li>/g)].map((m) => m[1] as string);
}

/** Signs a new person up through the real routes and returns the browser, signed in, with the recovery codes the page showed once. */
export async function signUp(h: Harness, over: { username?: string; email?: string; ip?: string } = {}): Promise<{ b: Browser; username: string; email: string; codes: string[] }> {
  const b = new Browser(h, over.ip);
  const username = over.username ?? uniqueName();
  const email = over.email ?? uniqueEmail();
  const csrf = await b.csrf('/signup');
  const res = await b.postForm('/signup', { username, email, csrf });
  if (res.status !== 200) throw new Error(`sign-up form answered ${res.status}: ${(await res.text()).slice(0, 300)} ${h.errors.map((e) => String((e as Error).stack ?? e)).join(' | ')}`);
  await h.drainMail();
  const link = h.f.mailer.lastLink(email);
  const landing = await b.get(link.replace(ORIGIN, ''));
  const html = await landing.text();
  const fields: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
  const done = await b.postForm('/auth/link', fields);
  if (done.status !== 200) throw new Error(`link click answered ${done.status}`);
  const codes = codesOn(await done.text());
  if (codes.length === 0) throw new Error('the page of a new account shows no recovery codes');
  return { b, username, email, codes };
}

export async function all<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...binds).all<T>()).results;
}
export async function one<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T | null> {
  return env.DB.prepare(sql).bind(...binds).first<T>();
}
