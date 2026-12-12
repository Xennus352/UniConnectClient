import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { SESSION_COOKIE, verifySession } from '@/lib/session';

const PROTECTED_PREFIXES = ['/student', '/lecturer', '/student-affair', '/admin'];

// Routes restricted to the system admin role at the edge, before any page
// render. Everything else under the protected prefixes only requires a valid
// session (role gating happens in the page's PageLayout).
const ADMIN_ONLY_PREFIXES = ['/admin/courses'];

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  const isProtected = PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
  if (!isProtected) return NextResponse.next();

  const raw = request.cookies.get(SESSION_COOKIE)?.value;
  const claims = raw ? await verifySession(raw) : null;
  if (claims?.email && claims?.role) {
    const isAdminOnly = ADMIN_ONLY_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
    );
    if (isAdminOnly && claims.role !== 'admin') {
      const homeUrl = new URL('/', request.url);
      return NextResponse.redirect(homeUrl);
    }
    return NextResponse.next();
  }

  const loginUrl = new URL('/', request.url);
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: ['/student/:path*', '/lecturer/:path*', '/student-affair/:path*', '/admin/:path*'],
};
