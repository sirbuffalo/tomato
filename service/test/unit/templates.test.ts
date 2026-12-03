import { describe, expect, it } from 'vitest';
import { LINK_MAIL_FIELDS, LINK_MAIL_KINDS, renderBrandedMail, renderMail } from '../../src/mail/templates';
import { NOTICE_KINDS, NOTICE_KIND_DEFS, type NoticeKind, renderTemplate, templateFieldReferences, templateFor } from '../../src/notices';

const SIGNIN = 'https://seeds.example.test/signin';

function sample(kind: NoticeKind): Record<string, string> {
  const f: Record<string, string> = {};
  for (const name of NOTICE_KIND_DEFS[kind].fields) f[name] = name === 'signin_url' ? SIGNIN : `value-of-${name}`;
  return f;
}

describe('the shared mail layout', () => {
  const ref = '0123456789abcdef';
  const link = 'https://seeds.example.test/action?t=sample&p=sample';
  const signup = 'https://seeds.example.test/signup';
  const cases = [
    ...NOTICE_KINDS.map((kind) => ({ kind, fields: sample(kind) })),
    ...LINK_MAIL_KINDS.map((kind) => ({ kind, fields: Object.fromEntries(LINK_MAIL_FIELDS[kind].map((field) => [field, field === 'link' ? link : field === 'signup_url' ? signup : `value-of-${field}`])) })),
  ];

  it.each(cases)('$kind retains its subject, fields and destinations in the transparent layout', ({ kind, fields }) => {
    const mail = renderBrandedMail(kind, fields, ref);
    expect(mail.subject).toBe(renderMail(kind, fields).subject);
    expect(mail.html).toContain('TOMATO / SEEDS');
    expect(mail.html).toContain('<h1');
    expect(mail.html).toContain('light dark');
    expect(mail.html).not.toMatch(/background|bgcolor|<img|<script|<link|\bsrc=/i);
    expect(mail.text).toContain(ref);
    expect(mail.html).toContain(ref);
    expect(mail.subject).not.toContain(ref);
    for (const field of Object.values(fields)) expect(mail.text).toContain(field);
    const expectedUrl = fields.link ?? fields.signin_url ?? fields.signup_url;
    const targets = [...mail.html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]?.replaceAll('&amp;', '&'));
    expect(targets).toEqual(expectedUrl === undefined ? [] : [expectedUrl]);
    if (expectedUrl !== undefined) expect(mail.html).toMatch(new RegExp(`${ref}</span></a>`));
  });

  it('retains the account instructions and escapes a notice label with an outlined sign-in action', () => {
    const mail = renderBrandedMail('passkey_added', { ...sample('passkey_added'), label: '<my key>' }, ref);
    expect(mail.html).toContain('&lt;my key&gt;');
    expect(mail.html).toContain('sign in and review your account');
    expect(mail.html).toContain('border:1px solid currentColor');
    expect(mail.text).toContain(`Sign in to Seeds (Reference ${ref})\n${SIGNIN}`);
    expect(() => renderBrandedMail('passkey_added', sample('passkey_added'), 'invalid')).toThrow('invalid mail reference');
  });

  it('leaves an unsupported notice destination as text', () => {
    const mail = renderBrandedMail('passkey_added', { ...sample('passkey_added'), signin_url: 'http://seeds.example.test/signin' }, ref);
    expect(mail.html).not.toContain('href=');
    expect(mail.text).toContain('http://seeds.example.test/signin');
  });
});

describe('template registry (27.1)', () => {
  it.each(NOTICE_KINDS)('%s has a template that uses exactly the fields of its kind', (kind) => {
    const refs = templateFieldReferences(kind).sort();
    const listed = [...NOTICE_KIND_DEFS[kind].fields].sort();
    for (const r of refs) expect(listed, `${kind} names ${r}`).toContain(r);
    expect(templateFor(kind).paragraphs.length).toBeGreaterThan(0);
    const mail = renderTemplate(kind, sample(kind));
    expect(mail.subject.length).toBeGreaterThan(3);
    expect(mail.text.length).toBeGreaterThan(20);
    expect(mail.html).toContain('<p>');
  });

  it('refuses a field that is not on the list of the kind', () => {
    expect(() => renderTemplate('seed_recovered', { ...sample('seed_recovered'), email: 'a@b.example' })).toThrow(/not on the list/);
  });

  it('refuses a missing field', () => {
    const f = sample('seed_recovered');
    delete f.host;
    expect(() => renderTemplate('seed_recovered', f)).toThrow(/missing/);
  });

  it('escapes every field in the HTML part and keeps control characters out of the subject', () => {
    const f = { ...sample('seed_recovered'), seed: '<script>alert(1)</script>"&\'', host: 'h\r\nBcc: x' };
    const mail = renderTemplate('seed_recovered', f);
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt;');
    expect(mail.html).toContain('&quot;');
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.text).not.toMatch(/\r/);
  });

  it('prints each field where the template says, in text and in html', () => {
    const mail = renderTemplate('tag_moved', { seed: 'dave/thing', host: 'git.example.test', tag: 'v1.2.0', date: '2026-12-01', signin_url: SIGNIN });
    expect(mail.subject).toBe('A tag of dave/thing now points at another commit');
    expect(mail.text).toContain('git.example.test');
    expect(mail.text).toContain('first recorded commit and hash stay');
    expect(mail.text).toContain(SIGNIN);
    expect(mail.html).toContain('v1.2.0');
  });

  it('the health warning carries the fix of 27.2', () => {
    const mail = renderTemplate('seed_health_warning', sample('seed_health_warning'));
    expect(mail.text).toContain('tomato seed publish NEW_URL');
    expect(mail.text).toContain('still exists and is public');
  });

  it('no template source holds an address, a token, a code or a link of its own', () => {
    for (const kind of NOTICE_KINDS) {
      const t = templateFor(kind);
      const src = [t.subject, ...t.paragraphs].join('\n');
      expect(src, kind).not.toMatch(/@/);
      expect(src, kind).not.toMatch(/https?:\/\//i);
      expect(src, kind).not.toMatch(/tsd_|Bearer|one-click|click here/i);
    }
  });

  it('a rendered mail contains no address and no link except the sign-in page passed in', () => {
    for (const kind of NOTICE_KINDS) {
      const mail = renderTemplate(kind, sample(kind));
      const all = `${mail.subject}\n${mail.text}\n${mail.html}`;
      expect(all, kind).not.toMatch(/@/);
      const links = [...all.matchAll(/https?:\/\/[^\s<"]+/g)].map((m) => m[0]);
      for (const l of links) expect(l, kind).toBe(SIGNIN);
    }
  });

  it('only kinds that ask for signin_url print a link, and "not you?" never links anywhere else', () => {
    for (const kind of NOTICE_KINDS) {
      const hasField = NOTICE_KIND_DEFS[kind].fields.includes('signin_url');
      expect(templateFieldReferences(kind).includes('signin_url'), kind).toBe(hasField);
    }
  });
});

describe('link mails (stage 5): the mails that carry a one-time link', () => {
  it('each prints only the fields on its list, escapes them in the HTML part, and names no field that is not on the list', async () => {
    const { LINK_MAIL_KINDS, LINK_MAIL_FIELDS, linkTemplateFieldReferences, renderLinkMail, renderMail } = await import('../../src/mail/templates');
    for (const kind of LINK_MAIL_KINDS) {
      expect(linkTemplateFieldReferences(kind).sort(), kind).toEqual([...LINK_MAIL_FIELDS[kind]].sort());
      const fields = Object.fromEntries(LINK_MAIL_FIELDS[kind].map((f) => [f, f === 'link' ? 'https://seeds.test/auth/link?t=A&p=B<script>' : `x<${f}>`]));
      const m = renderLinkMail(kind, fields);
      expect(m.html).not.toContain('<script>');
      expect(m.subject).not.toContain('http');
      expect(m.subject).not.toMatch(/[\r\n]/);
      expect(() => renderLinkMail(kind, { ...fields, extra: 'x' })).toThrow(/not on the list/);
      if (LINK_MAIL_FIELDS[kind].length > 0) expect(() => renderLinkMail(kind, {})).toThrow(/missing/);
      expect(renderMail(kind, fields).text).toBe(m.text);
    }
    expect(() => renderMail('nope', {})).toThrow();
  });

  it('renders a safe, prominent action while retaining the one-time instructions in text', async () => {
    const { renderLinkMail } = await import('../../src/mail/templates');
    const fields = { username: '<reader>', link: 'https://seeds.test/auth/link?t=a&x=b', minutes: '15' };
    const mail = renderLinkMail('signup_link', fields);
    expect(mail.html).toContain('href="https://seeds.test/auth/link?t=a&amp;x=b"');
    expect(mail.html).toContain('&lt;reader&gt;');
    expect(mail.html).toContain('Confirm account</a>');
    expect(mail.html).not.toContain('<reader>');
    expect(mail.text).toContain(fields.link);
    expect(mail.text).toContain('15 minutes');
    expect(mail.text).toContain('works once');
    expect(mail.text).toContain('ignore this mail');
    expect(() => renderLinkMail('signup_link', { ...fields, link: 'javascript:alert(1)' })).toThrow('invalid link mail URL');
    expect(() => renderLinkMail('signup_link', { ...fields, link: 'https://user:password@seeds.test/' })).toThrow('invalid link mail URL');
  });
});
