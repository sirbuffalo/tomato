// Structured logging with no personal data (architecture section 16: no email, no IP, no token in a log).
// The ONLY file that may call console (tools/lint.mjs). One JSON object per line.
//
// Two defences, because a log line is easy to get wrong:
//   1. a field whose NAME is on the deny list is replaced, whatever its value;
//   2. a string VALUE that looks like an email address or an IP address is replaced.
// Callers still should not pass personal data; this is the net, not the plan.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export interface Logger {
  log(level: LogLevel, event: string, fields?: LogFields): void;
}

const DENIED_NAME =
  /(^|_|-)(email|mail|ip|addr|address|token|secret|password|passwd|key|authorization|cookie|session|credential)(_|-|$)/i;
const EMAIL_VALUE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const IPV4_VALUE = /\b\d{1,3}(\.\d{1,3}){3}\b/;
const IPV6_VALUE = /\b[0-9a-f]{0,4}(:[0-9a-f]{0,4}){3,7}\b/i;

export const REDACTED = '[redacted]';

function scrubValue(v: unknown, depth: number): unknown {
  if (typeof v === 'string') {
    if (EMAIL_VALUE.test(v) || IPV4_VALUE.test(v) || IPV6_VALUE.test(v)) return REDACTED;
    return v.length > 300 ? v.slice(0, 300) + '...' : v;
  }
  if (v === null || typeof v === 'number' || typeof v === 'boolean' || v === undefined) return v;
  if (v instanceof Error) return v.name; // never the message: it may quote input
  if (depth >= 2) return '[deep]';
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => scrubValue(x, depth + 1));
  if (typeof v === 'object') return scrubFields(v as LogFields, depth + 1);
  return String(typeof v);
}

export function scrubFields(fields: LogFields, depth = 0): LogFields {
  const out: LogFields = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = DENIED_NAME.test(k.replace(/([a-z0-9])([A-Z])/g, '$1_$2')) ? REDACTED : scrubValue(v, depth);
  }
  return out;
}

export function formatLogLine(level: LogLevel, event: string, fields: LogFields | undefined, atMs: number): string {
  return JSON.stringify({ level, event, at: Math.floor(atMs / 1000), ...scrubFields(fields ?? {}) });
}

/** The production logger: JSON lines on the console (Workers Logs). `now` is injected (the Clock). */
export function consoleLogger(now: () => number): Logger {
  return {
    log(level, event, fields) {
      const line = formatLogLine(level, event, fields, now());
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    },
  };
}

/** A logger that keeps lines in memory; tests read `lines`. Used by the fakes. */
export function memoryLogger(now: () => number = () => 0): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    log(level, event, fields) {
      lines.push(formatLogLine(level, event, fields, now()));
    },
  };
}
