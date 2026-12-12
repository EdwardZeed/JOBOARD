import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { isValidSessionToken, SESSION_COOKIE } from './session';

// Server Actions are reachable by direct POST, so each one checks for itself
// instead of relying on proxy.ts alone.
export async function requireSession(): Promise<void> {
  const store = await cookies();
  if (!isValidSessionToken(store.get(SESSION_COOKIE)?.value)) redirect('/login');
}
