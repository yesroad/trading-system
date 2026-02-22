import { NextResponse } from 'next/server';
import { envOptionalServer } from '@/lib/env.server';
import { resolvePublicUrl } from '@/lib/public-url';
import { createSupabaseServerClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';

function normalizeReason(raw: string | null): string {
  if (raw === 'forbidden') return 'forbidden';
  return '';
}

export async function GET(req: Request) {
  const reqUrl = new URL(req.url);
  const publicOrigin = resolvePublicUrl({
    candidates: [
      envOptionalServer('NEXT_PUBLIC_APP_URL'),
      envOptionalServer('NEXT_PUBLIC_PUBLIC_URL'),
      envOptionalServer('PUBLIC_APP_URL'),
    ],
    fallback: reqUrl.origin,
  });
  const reason = normalizeReason(reqUrl.searchParams.get('reason'));

  const supabase = await createSupabaseServerClient();
  await supabase.auth.signOut();

  const loginUrl = new URL('/login', publicOrigin);
  if (reason) {
    loginUrl.searchParams.set('error', reason);
  }

  return NextResponse.redirect(loginUrl);
}
