import { redirect } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { isAllowedEmail } from '@/lib/auth/allowed-emails';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { signOutDashboardAction } from './actions';

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createSupabaseServerClient();
  const { data } = await supabase.auth.getUser();

  const email = data.user?.email ?? null;
  if (!data.user) {
    redirect('/login?next=%2Fdashboard%2Fcrypto');
  }

  if (!isAllowedEmail(email)) {
    redirect('/auth/logout?reason=forbidden');
  }

  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_20%_10%,rgba(15,23,42,0.11),transparent_34%),radial-gradient(circle_at_80%_90%,rgba(148,163,184,0.2),transparent_40%),linear-gradient(180deg,#f8fafc_0%,#eef2ff_100%)]">
      <div className="mx-auto max-w-[1280px] px-4 py-6 md:px-6 md:py-8">
        <header className="mb-4 flex flex-col gap-3 rounded-2xl border border-slate-300/80 bg-white/80 p-4 shadow-xs backdrop-blur md:flex-row md:items-start md:justify-between">
          <div>
            <p className="text-[11px] tracking-[0.22em] text-slate-500 uppercase">
              Trading Operations
            </p>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              Monitoring Control Tower
            </h1>
            <p className="pt-1 text-sm text-slate-600">Snapshot API 기반 실시간 운영 모니터링</p>
            <p className="pt-1 text-xs text-slate-500">로그인: {email}</p>
          </div>

          <form action={signOutDashboardAction}>
            <Button type="submit" variant="outline">
              로그아웃
            </Button>
          </form>
        </header>
        {children}
      </div>
    </main>
  );
}
