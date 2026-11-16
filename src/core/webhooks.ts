/** Authentication of custom-webhook deliveries. Returns an error message, or null when the delivery is authentic. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { WebhookDoc } from '../definition/schema.js';

const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const hmac = (algo: string, secret: string | Buffer, data: string, enc: 'hex' | 'base64' = 'hex') => createHmac(algo, secret).update(data).digest(enc);

export function verifyWebhook(doc: WebhookDoc, secret: string, req: { headers: Record<string, string>; rawBody: string; urlToken?: string }): string | null {
  const h = req.headers;
  const mode = doc.authMode ?? 'token';
  if (mode === 'token') {
    const m = /^Bearer\s+(.+)$/i.exec(h.authorization ?? '');
    return m && safeEq(m[1], secret) ? null : 'missing or invalid bearer token';
  }
  if (mode === 'url_token') return req.urlToken && safeEq(req.urlToken, secret) ? null : 'missing or invalid URL token';

  const body = req.rawBody;
  const bad = `invalid ${doc.signatureScheme} signature`;
  switch (doc.signatureScheme) {
    case 'github':
      return safeEq(h['x-hub-signature-256'] ?? '', `sha256=${hmac('sha256', secret, body)}`) ? null : bad;
    case 'sentry':
      return safeEq(h['sentry-hook-signature'] ?? '', hmac('sha256', secret, body)) ? null : bad;
    case 'vercel':
      return safeEq(h['x-vercel-signature'] ?? '', hmac('sha1', secret, body)) ? null : bad;
    case 'pagerduty': {
      const want = `v1=${hmac('sha256', secret, body)}`;
      return (h['x-pagerduty-signature'] ?? '').split(',').some((s) => safeEq(s.trim(), want)) ? null : bad;
    }
    case 'stripe': {
      const parts = Object.fromEntries((h['stripe-signature'] ?? '').split(',').map((p) => p.split('=') as [string, string]));
      if (!parts.t || !parts.v1) return bad;
      if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return 'stripe signature timestamp is outside the tolerance window';
      return safeEq(parts.v1, hmac('sha256', secret, `${parts.t}.${body}`)) ? null : bad;
    }
    case 'standard_webhooks': {
      const id = h['webhook-id'];
      const ts = h['webhook-timestamp'];
      if (!id || !ts) return bad;
      if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return 'webhook timestamp is outside the tolerance window';
      const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
      const want = hmac('sha256', key, `${id}.${ts}.${body}`, 'base64');
      return (h['webhook-signature'] ?? '').split(' ').some((s) => safeEq(s.replace(/^v1,/, ''), want)) ? null : bad;
    }
    default:
      return 'unsupported signature scheme';
  }
}

/** GitHub-style HMAC check used by the built-in GitHub events endpoint. */
export function verifyGithubSignature(secret: string, rawBody: string, header: string | undefined): boolean {
  return safeEq(header ?? '', `sha256=${hmac('sha256', secret, rawBody)}`);
}
