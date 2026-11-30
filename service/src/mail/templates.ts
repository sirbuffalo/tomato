// The template registry of owner notices (architecture section 27.1): ONE file, a plain-text body and a small HTML part for
// every notice kind, each limited to the exact fields its kind lists (src/notices/kinds.ts).
//
// Rules this file keeps (and test/unit/templates.test.ts checks):
//   - a template can print only a field on its kind's list: `renderTemplate` throws on a field outside the list, on a missing
//     field, and on a template whose own text names a field that is not on the list;
//   - the HTML part escapes every field; the text part strips control characters (no header injection through a subject);
//   - no address, no token, no code, no link except the plain sign-in page text passed in `signin_url`;
//     "not you?" points at the sign-in page (which then needs a sign-in), never at a one-click link.
// Placeholders are written {{name}}.

import { type NoticeKind, NOTICE_KINDS, kindDef } from '../notices/kinds';

export interface RenderedMail {
  subject: string;
  text: string;
  html: string;
}

interface Template {
  subject: string;
  /** Paragraphs; joined by a blank line in the text part and wrapped in <p> in the HTML part. */
  paragraphs: readonly string[];
}

const NOT_YOU = 'If this was not you, sign in at {{signin_url}} and review your account.';

const FIX_HEALTH =
  'To fix it: check that the repository still exists and is public. If it moved, run "tomato seed publish NEW_URL" in the seed\'s folder ' +
  '(the registry accepts a new location only if every recorded version\'s tag is found there at the same commit). ' +
  'Otherwise the seed page shows the last answer the registry got.';

const TEMPLATES: Readonly<Record<NoticeKind, Template>> = {
  seed_health_warning: {
    subject: 'The repository of {{seed}} stopped working',
    paragraphs: [
      'The registry has not been able to read the repository of {{seed}} on {{host}} since {{since}} ({{failure}}). Checked on {{date}}.',
      FIX_HEALTH,
      'Every recorded version stays listed and builds as before. If it keeps failing the seed will be marked unreachable (listing only: nothing is removed).',
    ],
  },
  seed_unreachable: {
    subject: '{{seed}} is marked unreachable',
    paragraphs: [
      'The registry has not been able to read the repository of {{seed}} on {{host}} since {{since}}, so the seed is now marked unreachable in the index on {{date}}.',
      'This is listing only: every recorded version stays and existing locks build as before. ' + FIX_HEALTH,
    ],
  },
  seed_recovered: {
    subject: '{{seed}} is working again',
    paragraphs: ['The registry can read the repository of {{seed}} on {{host}} again (checked {{date}}). Nothing more is needed.'],
  },
  tag_moved: {
    subject: 'A tag of {{seed}} now points at another commit',
    paragraphs: [
      'On {{date}} the registry saw that the tag {{tag}} of {{seed}} on {{host}} now points at a different commit than when it was recorded.',
      'The first recorded commit and hash stay: the version is unchanged and the move was flagged for a reviewer. A moved tag can mean the repository was taken over. To publish a change, tag the next version.',
      NOT_YOU,
    ],
  },
  tag_rejected: {
    subject: 'The tag {{tag}} of {{seed}} was not listed',
    paragraphs: [
      'The tag {{tag}} of {{seed}} on {{host}} did not become a version ({{reason_text}}), seen on {{date}}.',
      'A rejected tag is final for that tag: publish the next version. A reviewer may read it again on request.',
    ],
  },
  token_created: {
    subject: 'A new API token was created for your account',
    paragraphs: [
      'On {{date}} a new API token named "{{label}}" was created. Scopes: {{scopes}}. Expires: {{expires}}.',
      NOT_YOU,
    ],
  },
  email_changed: {
    subject: 'The email address of your account is being changed',
    paragraphs: [
      'On {{date}} the email address of your account was changed. You have {{cancel_days}} days to cancel the change.',
      NOT_YOU,
    ],
  },
  signin_method_added: {
    subject: 'A sign-in method was added to your account',
    paragraphs: ['On {{date}} the sign-in method {{method}} was added to your account.', NOT_YOU],
  },
  signin_method_removed: {
    subject: 'A sign-in method was removed from your account',
    paragraphs: ['On {{date}} the sign-in method {{method}} was removed from your account.', NOT_YOU],
  },
  recovery_started: {
    subject: 'Recovery of your account was started',
    paragraphs: ['On {{date}} someone started recovery of your account.', NOT_YOU],
  },
  recovery_finished: {
    subject: 'Recovery of your account was finished',
    paragraphs: ['On {{date}} recovery of your account was finished and its sign-in methods were reset.', NOT_YOU],
  },
  passkey_added: {
    subject: 'A passkey was added to your account',
    paragraphs: ['On {{date}} the passkey "{{label}}" was added to your account.', NOT_YOU],
  },
  passkey_removed: {
    subject: 'A passkey was removed from your account',
    paragraphs: ['On {{date}} the passkey "{{label}}" was removed from your account.', NOT_YOU],
  },
  yank_by_reviewer: {
    subject: 'A reviewer yanked {{seed}} {{version}}',
    paragraphs: [
      'On {{date}} a reviewer yanked version {{version}} of {{seed}} ({{yank_kind}}). The public reason: {{reason}}',
      'A yank is listing only: nothing is deleted and locked builds are not stopped.',
    ],
  },
  takedown: {
    subject: '{{seed}} was taken down',
    paragraphs: ['On {{date}} the registry took down {{seed}} ({{takedown_kind}}). The pointer is no longer listed.'],
  },
  short_name_decided: {
    subject: 'Your short name request for {{seed}}: {{outcome}}',
    paragraphs: ['On {{date}} a reviewer decided your request for the short name "{{short_name}}" for {{seed}}: {{outcome}}.'],
  },
  verification_decided: {
    subject: 'Your verification request: {{outcome}}',
    paragraphs: ['On {{date}} a reviewer decided your verification request: {{outcome}}. The reviewer\'s note is on your account page.'],
  },
  notice_digest: {
    subject: '{{count}} notices about your seeds',
    paragraphs: ['Notices folded together on {{date}} ({{count}}):', '{{summary}}'],
  },
  safety_ceiling_alarm: {
    subject: 'Safety notices passed the daily ceiling',
    paragraphs: ['On {{date}} {{count}} safety notices were sent today, past the ceiling of {{ceiling}}. They were all still sent.'],
  },
};

const PLACEHOLDER = /\{\{([a-z_]+)\}\}/g;

export function templateFor(kind: NoticeKind): Template {
  return TEMPLATES[kind];
}

/** Every field name the template of `kind` mentions (subject and every paragraph), without duplicates. */
export function templateFieldReferences(kind: NoticeKind): string[] {
  const t = TEMPLATES[kind];
  const found = new Set<string>();
  for (const src of [t.subject, ...t.paragraphs]) for (const m of src.matchAll(PLACEHOLDER)) found.add(m[1] as string);
  return [...found];
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** No control characters (so a subject cannot carry a header); the text is otherwise as given. */
function plain(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

function fill(src: string, fields: Readonly<Record<string, string>>, esc: (s: string) => string): string {
  return src.replace(PLACEHOLDER, (_m, name: string) => esc(fields[name] as string));
}

export function renderTemplate(kind: NoticeKind, fields: Readonly<Record<string, string>>): RenderedMail {
  const allowed = kindDef(kind).fields;
  for (const name of Object.keys(fields)) {
    if (!allowed.includes(name)) throw new Error(`template ${kind}: field "${name}" is not on the list of this kind`);
  }
  for (const name of allowed) {
    if (typeof fields[name] !== 'string') throw new Error(`template ${kind}: field "${name}" is missing`);
  }
  for (const name of templateFieldReferences(kind)) {
    if (!allowed.includes(name)) throw new Error(`template ${kind}: the template names field "${name}", which is not on the list of this kind`);
  }
  const t = TEMPLATES[kind];
  const clean: Record<string, string> = {};
  for (const name of allowed) clean[name] = plain(fields[name] as string);
  const subject = fill(t.subject, clean, (s) => s);
  const text = t.paragraphs.map((p) => fill(p, clean, (s) => s)).join('\n\n') + '\n';
  const html =
    '<!doctype html><html><body>' +
    t.paragraphs.map((p) => `<p>${fill(escapeHtml(p), clean, escapeHtml)}</p>`).join('') +
    '</body></html>';
  return { subject, text, html };
}


// ---- Link mails (architecture 10, 25.1): the mails that carry a one-time link. Not notices (section 27: a notice never carries a link). Each
// kind lists the exact fields it may print; the `link` is the ONLY place a raw link token is ever written, and it is written into the mail
// and nowhere else (the outbox row that holds it is sealed and erased when sent). Plain text with a small HTML part, like the notices.

export const LINK_MAIL_KINDS = ['signup_link', 'signup_link_provider', 'login_link', 'link_no_account'] as const;
export type LinkMailKind = (typeof LINK_MAIL_KINDS)[number];
export type MailTemplateName = NoticeKind | LinkMailKind;

export const LINK_MAIL_FIELDS: Readonly<Record<LinkMailKind, readonly string[]>> = {
  signup_link: ['username', 'link', 'minutes'],
  signup_link_provider: ['username', 'provider', 'link', 'minutes'],
  login_link: ['link', 'minutes'],
  link_no_account: ['signup_url'],
};

const LINK_TEMPLATES: Readonly<Record<LinkMailKind, Template>> = {
  signup_link: {
    subject: 'Confirm your new seeds account',
    paragraphs: [
      'Someone asked to create the account "{{username}}" with this address. To finish, open this link within {{minutes}} minutes. It works once:',
      '{{link}}',
      'If this was not you, ignore this mail: no account exists until the link is used.',
    ],
  },
  signup_link_provider: {
    subject: 'Confirm your new seeds account',
    paragraphs: [
      'Someone asked to create the account "{{username}}" with this address, and to connect a {{provider}} account to it so it can be used to sign in. To finish, open this link within {{minutes}} minutes, in the same browser that asked. It works once:',
      '{{link}}',
      'If this was not you, ignore this mail: no account exists until the link is used.',
    ],
  },
  login_link: {
    subject: 'Your sign-in link',
    paragraphs: [
      'To sign in, open this link within {{minutes}} minutes. It works once:',
      '{{link}}',
      'If this was not you, ignore this mail: nothing happens until the link is used.',
    ],
  },
  link_no_account: {
    subject: 'Sign-in attempt with this address',
    paragraphs: [
      'Someone asked to sign in with this address, but it has no account here. If that was you, you can create one: {{signup_url}}',
      'If it was not you, ignore this mail.',
    ],
  },
};

export function isLinkMailKind(k: string): k is LinkMailKind {
  return (LINK_MAIL_KINDS as readonly string[]).includes(k);
}

export function linkTemplateFieldReferences(kind: LinkMailKind): string[] {
  const t = LINK_TEMPLATES[kind];
  const found = new Set<string>();
  for (const src of [t.subject, ...t.paragraphs]) for (const m of src.matchAll(PLACEHOLDER)) found.add(m[1] as string);
  return [...found];
}

export function renderLinkMail(kind: LinkMailKind, fields: Readonly<Record<string, string>>): RenderedMail {
  const allowed = LINK_MAIL_FIELDS[kind];
  for (const name of Object.keys(fields)) if (!allowed.includes(name)) throw new Error(`link mail ${kind}: field "${name}" is not on the list of this kind`);
  for (const name of allowed) if (typeof fields[name] !== 'string') throw new Error(`link mail ${kind}: field "${name}" is missing`);
  for (const name of linkTemplateFieldReferences(kind)) if (!allowed.includes(name)) throw new Error(`link mail ${kind}: the template names field "${name}", which is not on the list`);
  const t = LINK_TEMPLATES[kind];
  const clean: Record<string, string> = {};
  for (const name of allowed) clean[name] = plain(fields[name] as string);
  const subject = fill(t.subject, clean, (x) => x);
  const text = t.paragraphs.map((p) => fill(p, clean, (x) => x)).join('\n\n') + '\n';
  const html =
    '<!doctype html><html><body>' +
    t.paragraphs.map((p) => `<p>${fill(escapeHtml(p), clean, escapeHtml)}</p>`).join('') +
    '</body></html>';
  return { subject, text, html };
}

/** Renders any mail template of the registry: a notice or a link mail. */
export function renderMail(template: string, fields: Readonly<Record<string, string>>): RenderedMail {
  if (isLinkMailKind(template)) return renderLinkMail(template, fields);
  if ((NOTICE_KINDS as readonly string[]).includes(template)) return renderTemplate(template as NoticeKind, fields);
  throw new Error('unknown mail template');
}

/** All kinds have a template (a test walks this). */
export const TEMPLATE_KINDS: readonly NoticeKind[] = NOTICE_KINDS;
