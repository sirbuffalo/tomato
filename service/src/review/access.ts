import { jwkFor } from '../auth/providers/jwks';
import type { Svc } from '../auth/svc';
import { reviewerFormToken, reviewerIdentityHash } from '../auth/email';
import { sha256Hex } from '../crypto/hash';
import { parseJws, verifySignature } from '../crypto/jwt';

export interface Reviewer {
  id: number;
  role: 'reviewer' | 'admin';
}

export async function accessReviewer(svc: Svc, request: Request): Promise<{ actor: Reviewer; binding: string } | null> {
  const { ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUDIENCE: audience } = svc.env;
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!issuer || !/^https:\/\/[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/.test(issuer) ||
      !audience || !token || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  try {
    const { header, payload, signingInput, signature } = parseJws(token);
    const { kid } = header;
    if (header.alg !== 'RS256' || header.crit !== undefined || typeof kid !== 'string' || !/^[\w-]{1,128}$/.test(kid)) return null;
    const now = svc.now();
    if (payload.iss !== issuer || payload.type !== 'app' || !Array.isArray(payload.aud) || !payload.aud.includes(audience) ||
        typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp) || payload.exp <= now ||
        typeof payload.iat !== 'number' || !Number.isSafeInteger(payload.iat) || payload.iat > now + 30 ||
        (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || !Number.isSafeInteger(payload.nbf) || payload.nbf > now)) ||
        typeof payload.sub !== 'string' || !payload.sub || typeof payload.email !== 'string') return null;
    const key = await jwkFor(svc, issuer + '/cdn-cgi/access/certs', kid);
    if (!key || !await verifySignature('RS256', key, signingInput, signature)) return null;
    const hash = await reviewerIdentityHash(svc.env, payload.email);
    if (!hash) return null;
    const actor = await svc.db.prepare('SELECT id, role FROM review_roles WHERE identity_hash = ? AND active = 1').bind(hash).first<Reviewer>();
    return actor ? { actor, binding: await sha256Hex(token) } : null;
  } catch {
    return null;
  }
}

export function formToken(svc: Svc, binding: string, path: string): Promise<string> {
  return reviewerFormToken(svc.env, binding, path);
}
