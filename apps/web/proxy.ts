import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { isValidSessionToken, SESSION_COOKIE } from '@/lib/session';

// /api/mcp is machine-to-machine and checks its own bearer token.
const PUBLIC_PATHS = new Set(['/login', '/api/mcp']);

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (PUBLIC_PATHS.has(pathname)) return NextResponse.next();
  if (isValidSessionToken(request.cookies.get(SESSION_COOKIE)?.value)) return NextResponse.next();

  const loginUrl = new URL('/login', request.url);
  // Keeps the query string, so the bookmarklet's ?url= survives signing in.
  if (pathname !== '/') loginUrl.searchParams.set('from', `${pathname}${search}`);
  return NextResponse.redirect(loginUrl, 303);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
