'use client';

import * as React from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { DashboardShell } from './dashboard-shell';
import type { DashboardRouteKey } from './types';

export function DashboardClientShell({ routeKey }: { routeKey: DashboardRouteKey }) {
  const [mounted, setMounted] = React.useState(false);

  React.useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) {
    return (
      <Card className="border-slate-300/80 bg-white/90">
        <CardContent className="p-8 text-center text-sm text-slate-600">
          대시보드 화면을 준비 중입니다...
        </CardContent>
      </Card>
    );
  }

  return <DashboardShell routeKey={routeKey} />;
}
