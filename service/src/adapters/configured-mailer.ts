import type { Env } from '../env';
import type { Mailer } from '../seams/mailer';
import type { Settings } from '../settings';
import { cloudflareEmailMailer } from './cloudflare-email';
import { resendMailer } from './resend-email';

/** Select exactly the configured provider; unsupported selections never fall back to another sender. */
export function configuredMailer(env: Env, settings: () => Promise<Settings>, fetchFn: (input: string, init: RequestInit) => Promise<Response>): Mailer {
  return {
    async send(message) {
      const config = await settings();
      switch (config.get('mail.provider')) {
        case 'cloudflare': return cloudflareEmailMailer(env.EMAIL).send(message);
        case 'resend':
          if (env.ENVIRONMENT === 'staging' && (!env.STAGING_MAIL_RECIPIENT || message.to.toLowerCase() !== env.STAGING_MAIL_RECIPIENT.toLowerCase())) {
            return { ok: false, retryable: false, reason: 'staging_recipient_denied' };
          }
          return resendMailer(env.MAIL_API_KEY, config.get('mail.domain'), fetchFn).send(message);
        default: return { ok: false, retryable: false, reason: 'mail_provider_unavailable' };
      }
    },
  };
}
