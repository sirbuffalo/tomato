// Writing the audit log (architecture 25.2 rule 11, S4, S8): one place builds the statement, and it REFUSES a `detail` that holds an email
// address, a token-shaped value or a field named like a secret. The table's triggers do the rest (append-only; at most
// `audit_per_actor_per_day` rows for one account, token or reviewer; the retention and archive rules of section 29.4).
import type { AUDIT_ACTOR_KIND } from './enums';

export type AuditActorKind = (typeof AUDIT_ACTOR_KIND)[number];

export interface AuditEntry {
  at: number;
  actorKind: AuditActorKind;
  /** The actor's id, null for the system. Never an address or a name. */
  actorId: number | null;
  /** A dotted word: `signin.ok`, `token.created`, `notice.sent`, `settings.changed`, `yank.reviewer`. */
  action: string;
  /** What it was done to: `owner/name`, `owner/name@1.2.0`, `account:12`. Never an address. */
  target?: string;
  /** Small facts: kinds, ids, counts, reason codes. Never an email address, a token or a code. */
  detail?: Record<string, unknown>;
  /** Shown in the public part of the index or the reviewers' public log (a yank, a suspension). */
  public?: boolean;
}

export class AuditDetailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditDetailError';
  }
}

const EMAIL = /[^\s@"/]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/; // not `owner/name@1.2.0`: the last label is letters
const TOKEN = /\btsd_[A-Za-z0-9_-]{8,}|\bBearer\s+\S+|[A-Za-z0-9_-]{43,}/;
const DENIED_KEY = /(^|_)(email|mail|token|secret|password|passwd|code|credential|authorization|cookie|address)(_|$)/i;
const ACTION = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

function scan(value: unknown, path: string, depth: number): void {
  if (depth > 4) throw new AuditDetailError(`audit detail is nested too deeply at ${path}`);
  if (typeof value === 'string') {
    // a pure-hex value is a hash or a commit: public
    if (EMAIL.test(value)) throw new AuditDetailError(`audit detail ${path} looks like an email address`);
    for (const m of value.matchAll(new RegExp(TOKEN, 'g'))) if (!/^[0-9a-f]+$/i.test(m[0])) throw new AuditDetailError(`audit detail ${path} looks like a token`);
  } else if (Array.isArray(value)) {
    value.slice(0, 50).forEach((v, i) => scan(v, `${path}[${i}]`, depth + 1));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (DENIED_KEY.test(k.replace(/([a-z0-9])([A-Z])/g, '$1_$2'))) throw new AuditDetailError(`audit detail has a field named ${k}: an audit row holds no email, token or code`);
      scan(v, `${path}.${k}`, depth + 1);
    }
  } else if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw new AuditDetailError(`audit detail ${path} is not JSON`);
  }
}

/** The text of a detail, or throws. Also used by tests that scan the table. */
export function checkAuditDetail(detail: Record<string, unknown> | undefined): string {
  const d = detail ?? {};
  scan(d, 'detail', 0);
  return JSON.stringify(d);
}

export function auditStatement(db: D1Database, e: AuditEntry): D1PreparedStatement {
  if (!ACTION.test(e.action)) throw new AuditDetailError('audit action is a dotted lower-case word');
  if (e.target !== undefined && EMAIL.test(e.target)) throw new AuditDetailError('audit target looks like an email address');
  const detail = checkAuditDetail(e.detail);
  return db
    .prepare('INSERT INTO audit_log (at, actor_kind, actor_id, action, target, detail, public) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(e.at, e.actorKind, e.actorId, e.action, e.target ?? null, detail, e.public === true ? 1 : 0);
}

/** Like `auditStatement`, for an ACCOUNT actor whose id is not known yet (the same batch creates the account): the id is read by username. */
export function auditStatementForUsername(db: D1Database, e: Omit<AuditEntry, 'actorKind' | 'actorId'>, username: string): D1PreparedStatement {
  if (!ACTION.test(e.action)) throw new AuditDetailError('audit action is a dotted lower-case word');
  if (e.target !== undefined && EMAIL.test(e.target)) throw new AuditDetailError('audit target looks like an email address');
  const detail = checkAuditDetail(e.detail);
  return db
    .prepare("INSERT INTO audit_log (at, actor_kind, actor_id, action, target, detail, public) SELECT ?, 'account', id, ?, ?, ?, ? FROM accounts WHERE username = ?")
    .bind(e.at, e.action, e.target ?? null, detail, e.public === true ? 1 : 0, username);
}
