'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { createSessionToken, requireEnv, safeEqual, SESSION_COOKIE, SESSION_TTL_SECONDS } from '@/lib/session';

// Only same-site paths, so ?from= can't bounce a fresh login to another host.
function safeReturnPath(from: string): string {
  const base = 'http://joboard.invalid';
  const target = new URL(from || '/', base);
  const path = `${target.pathname}${target.search}`;
  // "/.//evil.com" stays on base but normalizes to "//evil.com", which a browser reads as another host.
  return target.origin === base && !path.startsWith('//') ? path : '/';
}

export async function login(formData: FormData) {
  const password = String(formData.get('password') ?? '');
  const from = safeReturnPath(String(formData.get('from') ?? ''));

  if (!safeEqual(password, requireEnv('DASHBOARD_PASSWORD'))) {
    // Slows guessing; the real protection is a long random password.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    redirect(`/login?error=1&from=${encodeURIComponent(from)}`);
  }

  (await cookies()).set(SESSION_COOKIE, createSessionToken(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
  redirect(from);
}

export async function logout() {
  (await cookies()).delete(SESSION_COOKIE);
  redirect('/login');
}
