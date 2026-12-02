// Private sign-in rehearsal only. The deployment must also be behind Access, use a single-recipient
// mail binding, omit R2 and cron bindings, and disable preview URLs. This is not a production entrypoint.
import { handleFetch } from './app';
import { productionDeps } from './deps';
import type { Deps } from './deps';
import type { Env } from './env';
import { handleQueue } from './jobs/consumer';
import { parseJobMessage } from './jobs/messages';
import { isMailEvent } from './mail/events';
import { QUICKSAND_PATH } from './web/quicksand';

export function stagingRequestAllowed(request: Request): boolean {
  const path = new URL(request.url).pathname;
  if (path === QUICKSAND_PATH) return request.method === 'GET' || request.method === 'HEAD';
  if (request.method === 'GET') return ['/signup', '/signin', '/auth/link', '/account', '/signin/recovery'].includes(path);
  if (request.method === 'POST') return ['/signup', '/signin', '/auth/link', '/signout', '/signout/all', '/account/passkeys/new', '/account/passkeys', '/account/passkeys/remove', '/auth/passkey/options', '/auth/passkey', '/signin/recovery', '/account/recovery-codes'].includes(path);
  return false;
}

/** Only fixed, non-personal outcomes may be retained by the opt-in staging diagnostic. */
export function stagingMailOutcome(event: string, fields?: Record<string, unknown>): string | null {
  if (event === 'mail.unreadable') return 'unreadable';
  if (event === 'mail.template_refused') return 'template_refused';
  if (event !== 'mail.send_failed') return null;
  const reason = fields?.reason;
  if (typeof reason !== 'string') return 'send_failed';
  if (/^resend_http_[1-5][0-9]{2}$/.test(reason)) return reason;
  return ['resend_unavailable', 'resend_invalid_response', 'mail_configuration_invalid', 'staging_recipient_denied', 'mail_provider_unavailable'].includes(reason) ? reason : 'send_failed';
}

export function stagingFetch(request: Request, env: Env, deps: Deps, ctx: ExecutionContext): Promise<Response> | Response {
  if (env.ENVIRONMENT !== 'staging' || !stagingRequestAllowed(request)) return new Response('Not found', { status: 404 });
  return handleFetch(request, env, deps, ctx);
}

export async function stagingQueue(batch: MessageBatch<unknown>, dispatch: (batch: MessageBatch<unknown>) => Promise<void>): Promise<void> {
  const messages = batch.messages.filter((message) => {
    if (parseJobMessage(message.body)?.kind === 'mail' || isMailEvent(message.body)) return true;
    message.ack();
    return false;
  });
  if (messages.length === 0) return;
  await dispatch({
    queue: batch.queue, metadata: batch.metadata, messages,
    ackAll: () => messages.forEach((message) => message.ack()),
    retryAll: (options) => messages.forEach((message) => message.retry(options)),
  });
}

export default {
  fetch(request, env, ctx) {
    if (env.ENVIRONMENT !== 'staging' || !stagingRequestAllowed(request)) return new Response('Not found', { status: 404 });
    return stagingFetch(request, env, productionDeps(env), ctx);
  },
  async queue(batch, env) {
    if (env.ENVIRONMENT !== 'staging') { batch.ackAll(); return; }
    const deps = productionDeps(env);
    const outcomes: string[] = [];
    const logger = deps.log;
    deps.log = { log(level, event, fields) {
      logger.log(level, event, fields);
      if (env.STAGING_MAIL_DIAGNOSTICS === 'true') {
        const outcome = stagingMailOutcome(event, fields);
        if (outcome !== null && outcomes.length < 1) outcomes.push(outcome);
      }
    } };
    await stagingQueue(batch, (allowed) => handleQueue(allowed, env, deps));
    for (const outcome of outcomes) {
      // This optional table is provisioned only for an isolated rehearsal, never by the application.
      try { await env.DB.prepare('INSERT INTO staging_mail_diagnostics (outcome, created_at) VALUES (?, ?)').bind(outcome, deps.clock.nowSeconds()).run(); } catch { /* diagnostics must not change queue outcomes */ }
    }
  },
} satisfies ExportedHandler<Env>;
