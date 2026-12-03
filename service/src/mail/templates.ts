// The template registry of owner notices (architecture section 27.1): ONE file, a plain-text body and a small HTML part for
// every notice kind, each limited to the exact fields its kind lists (src/notices/kinds.ts).
//
// Rules this file keeps (and test/unit/templates.test.ts checks):
//   - a template can print only a field on its kind's list: `renderTemplate` throws on a field outside the list, on a missing
//     field, and on a template whose own text names a field that is not on the list;
//   - the HTML part escapes every field; the text part strips control characters (no header injection through a subject);
//   - no address, no token, no code, no link except the sign-in page passed in `signin_url`;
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
  token_first_publish: {
    subject: 'An API token registered {{seed}}',
    paragraphs: [
      'On {{date}}, one of your API tokens registered {{seed}} from {{host}} on its first publish.',
      'If this was not you, sign in at {{signin_url}} and revoke the token.',
    ],
  },

  token_created: {
    subject: 'A new API token was created for your account',
    paragraphs: [
      'On {{date}} a new API token named "{{label}}" was created. Scopes: {{scopes}}. Expires: {{expires}}.',
      NOT_YOU,
    ],
  },
  email_change_asked: {
    subject: 'A change of the email address of your account was asked for',
    paragraphs: [
      'On {{date}} someone, signed in to your account, asked to change its email address to another one. Nothing changes yet: the new address must be confirmed first, and the change then waits {{cancel_days}} days. This address keeps working until then.',
      'To stop it, sign in (an email link to this address works) and press "Cancel the change" on your account page.',
      NOT_YOU,
    ],
  },
  email_change_confirmed: {
    subject: 'The new email address of your account was confirmed',
    paragraphs: [
      'On {{date}} the new address of your account was confirmed. The change takes effect on {{effective}}, and this address then stops signing in to the account. Until then it keeps working, and you can cancel.',
      'To stop it, sign in (an email link to this address works) and press "Cancel the change" on your account page.',
      NOT_YOU,
    ],
  },
  email_changed: {
    subject: 'The email address of your account was changed',
    paragraphs: ['On {{date}} the email address of your account was changed to the new one that was confirmed. This address no longer signs in to the account and gets no more mail from it.', NOT_YOU],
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
    paragraphs: ['On {{date}} a reviewer started recovery of your account. It can finish on or after {{effective}}. If you can still sign in, you can cancel the recovery from your account page before that date.', NOT_YOU],
  },
  recovery_finished: {
    subject: 'Recovery of your account was finished',
    paragraphs: ['On {{date}} a reviewer finished recovery of your account. {{outcome}}', NOT_YOU],
  },
  recovery_code_used: {
    subject: 'A recovery code was used to sign in',
    paragraphs: ['On {{date}} a one-time recovery code was used to sign in to your account. Unused recovery codes left after that sign-in: {{unused}}.', 'If this was not you, sign in at {{signin_url}} and make new recovery codes. The old set will stop working.'],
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
      'This listing-only yank leaves locked builds in place. Sign in at {{signin_url}} to review your release.',
    ],
  },
  unyank_by_reviewer: {
    subject: 'A reviewer removed the emergency yank of {{seed}} {{version}}',
    paragraphs: ['On {{date}} a reviewer removed the emergency yank of {{seed}} {{version}}. The reason: {{reason}}', 'Sign in at {{signin_url}} to review your release.'],
  },
  report_yank_requested: {
    subject: 'A reviewer asks you to yank {{seed}} {{version}}',
    paragraphs: ['On {{date}} a reviewer asked you to yank {{seed}} {{version}}. The reason: {{reason}}', 'Sign in at {{signin_url}} to use your release controls.'],
  },
  owner_yank_changed: {
    subject: 'Version {{version}} of {{seed}} was {{outcome}}',
    paragraphs: ['On {{date}}, the owner {{outcome}} version {{version}} of {{seed}} in the Seeds Registry.'],
  },

  takedown: {
    subject: '{{seed}} was taken down',
    paragraphs: ['On {{date}} the registry took down {{seed}} ({{takedown_kind}}). The pointer is no longer listed.'],
  },
  short_name_decided: {
    subject: 'Your short name request for {{seed}}: {{outcome}}',
    paragraphs: ['On {{date}} a reviewer decided your request for the short name "{{short_name}}" for {{seed}}: {{outcome}}. {{reason}}', 'Sign in at {{signin_url}} to review your seed.'],
  },
  verification_decided: {
    subject: 'Your verification request: {{outcome}}',
    paragraphs: ['On {{date}} a reviewer decided your verification request: {{outcome}}. {{reason}}', 'Sign in at {{signin_url}} to review your account.'],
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

export const LINK_MAIL_KINDS = ['signup_link', 'signup_link_provider', 'login_link', 'link_no_account', 'email_change_link', 'email_change_taken', 'reviewer_recovery_link'] as const;
export type LinkMailKind = (typeof LINK_MAIL_KINDS)[number];
export type MailTemplateName = NoticeKind | LinkMailKind;

export const LINK_MAIL_FIELDS: Readonly<Record<LinkMailKind, readonly string[]>> = {
  signup_link: ['username', 'link', 'minutes'],
  signup_link_provider: ['username', 'provider', 'link', 'minutes'],
  login_link: ['link', 'minutes'],
  link_no_account: ['signup_url'],
  email_change_link: ['username', 'link', 'minutes'],
  email_change_taken: [],
  reviewer_recovery_link: ['username', 'link', 'minutes'],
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
  email_change_link: {
    subject: 'Confirm the new email address of a seeds account',
    paragraphs: [
      'The account "{{username}}" asked to use this address as its email address. To confirm it, open this link within {{minutes}} minutes, signed in to that account. It works once:',
      '{{link}}',
      'The change then waits several days before it takes effect, and the account\'s current address is told. If this was not you, ignore this mail: nothing happens unless the link is used.',
    ],
  },
  email_change_taken: {
    subject: 'This address is already used by an account',
    paragraphs: [
      'Someone asked to use this address as the email address of a seeds account, but it already belongs to an account here, so nothing was changed.',
      'If that was you, sign in to the account that has this address. If it was not you, ignore this mail.',
    ],
  },
  reviewer_recovery_link: {
    subject: 'Confirm your mailbox for account recovery',
    paragraphs: [
      'A reviewer asked you to confirm this mailbox for the account "{{username}}". Open this link within {{minutes}} minutes and confirm the mailbox:',
      '{{link}}',
      'You can sign in by email once a reviewer completes the recovery.',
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

export function renderLinkMail(kind: LinkMailKind, fields: Readonly<Record<string, string>>, requestRef?: string): RenderedMail {
  const allowed = LINK_MAIL_FIELDS[kind];
  for (const name of Object.keys(fields)) if (!allowed.includes(name)) throw new Error(`link mail ${kind}: field "${name}" is not on the list of this kind`);
  for (const name of allowed) if (typeof fields[name] !== 'string') throw new Error(`link mail ${kind}: field "${name}" is missing`);
  for (const name of linkTemplateFieldReferences(kind)) if (!allowed.includes(name)) throw new Error(`link mail ${kind}: the template names field "${name}", which is not on the list`);
  const t = LINK_TEMPLATES[kind];
  const clean: Record<string, string> = {};
  for (const name of allowed) clean[name] = plain(fields[name] as string);
  const subject = fill(t.subject, clean, (x) => x);
  const paragraphs = t.paragraphs.map((p) => fill(p, clean, (x) => x));
  if (kind === 'signup_link' || kind === 'signup_link_provider' || kind === 'login_link') {
    const link = clean.link as string;
    let url: URL;
    try { url = new URL(link); } catch { throw new Error('invalid link mail URL'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid link mail URL');
    const title = kind === 'login_link' ? 'Sign in to Seeds' : 'Confirm your account';
    const action = kind === 'login_link' ? 'Sign in to Seeds' : 'Confirm account';
    const reference = typeof requestRef === 'string' && /^[0-9a-f]{16}$/.test(requestRef) ? `Request ${requestRef}` : '';
    const actionLabel = reference === '' ? action : `${action}<br><span style="font-size:12px">${reference}</span>`;
    if (reference !== '') paragraphs[1] = `${action} (${reference})\n${link}`;
    const paragraph = (p: string) => `<p style="margin:0 0 20px;font-size:16px;line-height:1.6;color:#2a1c19">${fill(escapeHtml(p), clean, escapeHtml)}</p>`;
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title></head>' +
      '<body style="margin:0;padding:0;background:#fffaf7;color:#2a1c19;font-family:Arial,Helvetica,sans-serif">' +
      '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#fffaf7"><tr><td align="center" style="padding:32px 16px">' +
      '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #ebddd7"><tr><td style="padding:32px">' +
      '<p style="margin:0 0 24px;color:#c62e1a;font-size:14px;font-weight:bold;letter-spacing:0.04em">TOMATO / SEEDS</p>' +
      `<h1 style="margin:0 0 20px;font-size:26px;line-height:1.25;color:#2a1c19">${title}</h1>` +
      paragraph(t.paragraphs[0] as string) +
      `<p style="margin:0 0 24px"><a href="${escapeHtml(link)}" style="display:inline-block;background:#eb3c27;color:#1a0805;font-size:16px;font-weight:bold;text-decoration:none;padding:14px 22px;border-radius:8px">${actionLabel}</a></p>` +
      paragraph(t.paragraphs[2] as string) +
      '</td></tr></table></td></tr></table></body></html>';
    return { subject, text: paragraphs.join('\n\n') + '\n', html };
  }
  const html =
    '<!doctype html><html><body>' +
    t.paragraphs.map((p) => `<p>${fill(escapeHtml(p), clean, escapeHtml)}</p>`).join('') +
    '</body></html>';
  return { subject, text: paragraphs.join('\n\n') + '\n', html };
}

/** Renders existing outbox rows, including rows previously attempted with this exact body. Keep the output stable. */
export function renderMail(template: string, fields: Readonly<Record<string, string>>, requestRef?: string): RenderedMail {
  if (isLinkMailKind(template)) return renderLinkMail(template, fields, requestRef);
  if ((NOTICE_KINDS as readonly string[]).includes(template)) return renderTemplate(template as NoticeKind, fields);
  throw new Error('unknown mail template');
}

const LINK_ACTIONS: Partial<Record<LinkMailKind, { title: string; label: string; field: 'link' | 'signup_url' }>> = {
  signup_link: { title: 'Confirm your account', label: 'Confirm account', field: 'link' },
  signup_link_provider: { title: 'Confirm your account', label: 'Confirm account', field: 'link' },
  login_link: { title: 'Sign in to Seeds', label: 'Sign in to Seeds', field: 'link' },
  email_change_link: { title: 'Confirm your new email address', label: 'Confirm email address', field: 'link' },
  reviewer_recovery_link: { title: 'Confirm your recovery email', label: 'Confirm email address', field: 'link' },
  link_no_account: { title: 'Sign-in attempt with this address', label: 'Create an account', field: 'signup_url' },
};

function httpsLink(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

function mailParagraph(html: string): string {
  return `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;overflow-wrap:anywhere;word-break:break-word">${html}</p>`;
}

function mailLayout(title: string, body: string): string {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">' +
    `<title>${escapeHtml(title)}</title></head>` +
    '<body style="margin:0;padding:0;color-scheme:light dark;font-family:Arial,Helvetica,sans-serif">' +
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:24px 16px">' +
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px"><tr><td align="left">' +
    '<p style="margin:0 0 14px;font-size:14px;line-height:1.4;font-weight:bold;letter-spacing:.08em">TOMATO / SEEDS</p>' +
    `<h1 style="margin:0 0 16px;font-size:26px;line-height:1.25;overflow-wrap:anywhere;word-break:break-word">${escapeHtml(title)}</h1>` +
    body + '</td></tr></table></td></tr></table></body></html>';
}

/** The transparent layout, selected only by new outbox rows. The reference is public, independent of the recipient and any credential. */
export function renderBrandedMail(kind: string, fields: Readonly<Record<string, string>>, requestRef?: string): RenderedMail {
  if (typeof requestRef !== 'string' || !/^[0-9a-f]{16}$/.test(requestRef)) throw new Error('invalid mail reference');
  // Reuse the same field validation and subject as existing mail.
  const previous = renderMail(kind, fields);
  const linkKind = isLinkMailKind(kind) ? kind : null;
  const template = linkKind === null ? TEMPLATES[kind as NoticeKind] : LINK_TEMPLATES[linkKind];
  const linkAction = linkKind === null ? undefined : LINK_ACTIONS[linkKind];
  const clean = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, plain(value)]));
  const actionField = linkAction?.field ?? 'signin_url';
  const url = clean[actionField];
  const hasAction = typeof url === 'string' && httpsLink(url);
  const label = linkAction?.label ?? 'Sign in to Seeds';
  const reference = `${linkAction?.field === 'link' ? 'Request' : 'Reference'} ${requestRef}`;
  const text: string[] = [];
  const html: string[] = [];
  if (!hasAction) {
    text.push(reference);
    html.push(mailParagraph(reference));
  }
  for (const paragraph of template.paragraphs) {
    const withAction = hasAction && paragraph.includes(`{{${actionField}}}`);
    const copy = withAction
      ? paragraph.replace('{{link}}', '').replace(' at {{signin_url}}', '').replace(': {{signup_url}}', '.')
      : paragraph;
    if (copy !== '') {
      text.push(fill(copy, clean, (x) => x));
      html.push(mailParagraph(fill(escapeHtml(copy), clean, escapeHtml)));
    }
    if (withAction) {
      text.push(`${label} (${reference})\n${url}`);
      html.push(mailParagraph(`<a href="${escapeHtml(url)}" style="display:inline-block;color:inherit;border:1px solid currentColor;border-radius:6px;padding:10px 14px;font-weight:bold;text-decoration:underline">${label}<br><span style="font-size:13px;font-weight:normal">${reference}</span></a>`));
    }
  }
  return { subject: previous.subject, text: text.join('\n\n') + '\n', html: mailLayout(linkAction?.title ?? previous.subject, html.join('')) };
}

/** All kinds have a template (a test walks this). */
export const TEMPLATE_KINDS: readonly NoticeKind[] = NOTICE_KINDS;
