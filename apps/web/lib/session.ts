import { createHash, createHmac, timingSafeEqual } from 'crypto';

export const SESSION_COOKIE = 'joboard_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

// Hashing first gives equal-length buffers, so the comparison leaks neither content nor length.
export function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function requireEnv(name: 'DASHBOARD_PASSWORD' | 'SESSION_SECRET' | 'MCP_AUTH_TOKEN'): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set — refusing to serve without authentication.`);
  return value;
}

// The password is part of the signature, so changing it signs every device out.
function sign(expiresAt: string): string {
  return createHmac('sha256', requireEnv('SESSION_SECRET'))
    .update(`${expiresAt}.${requireEnv('DASHBOARD_PASSWORD')}`)
    .digest('hex');
}

export function createSessionToken(): string {
  const expiresAt = String(Date.now() + SESSION_TTL_SECONDS * 1000);
  return `${expiresAt}.${sign(expiresAt)}`;
}

export function isValidSessionToken(token: string | undefined): boolean {
  const [expiresAt, signature] = token?.split('.') ?? [];
  if (!expiresAt || !signature) return false;
  return safeEqual(signature, sign(expiresAt)) && Number(expiresAt) > Date.now();
}
