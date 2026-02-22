'use client';

import * as React from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { useSnapshotQuery } from '@/queries/snapshot';
import { MarketTabs } from './market-tabs';
import { TradingSignalsPanel } from './trading-signals-panel';
import { RiskAlertsWidget } from './risk-alerts-widget';
import { TradeHistoryTable } from './trade-history-table';
import { SymbolAccordionList } from './symbol-accordion-list';
import { formatCurrency, formatLocalDateTime, toPercentString } from './format';
import { ROUTE_TO_MARKET, type DashboardRouteKey } from './types';

function parsePositiveInt(raw: string | null, fallback: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return value;
}

export function DashboardShell({ routeKey }: { routeKey: DashboardRouteKey }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const page = parsePositiveInt(searchParams.get('page'), 1);
  const openIdParam = searchParams.get('open');
  const openId = openIdParam ? String(openIdParam) : null;

  const market = ROUTE_TO_MARKET[routeKey];

  const updateSearch = React.useCallback(
    (patch: Record<string, string | null>) => {
      const next = new URLSearchParams(searchParams.toString());
      Object.entries(patch).forEach(([key, value]) => {
        if (value === null || value.length === 0) {
          next.delete(key);
          return;
        }
        next.set(key, value);
      });
      const query = next.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  const handlePageChange = React.useCallback(
    (next: number) => {
      updateSearch({
        page: next <= 1 ? null : String(next),
        open: null,
      });
    },
    [updateSearch],
  );

  const handleOpenChange = React.useCallback(
    (next: string | null) => {
      updateSearch({
        open: next,
      });
    },
    [updateSearch],
  );

  const snapshotQuery = useSnapshotQuery({ refetchInterval: 10_000 });

  if (snapshotQuery.isLoading) {
    return (
      <Card>
        <CardContent className="p-8 text-center text-sm text-slate-500">
          대시보드 로딩 중...
        </CardContent>
      </Card>
    );
  }

  if (snapshotQuery.isError || !snapshotQuery.data) {
    return (
      <Card className="border-rose-200 bg-rose-50">
        <CardContent className="p-8 text-center text-sm text-rose-700">
          스냅샷 데이터를 불러오지 못했습니다.
        </CardContent>
      </Card>
    );
  }

  const snapshot = snapshotQuery.data;
  const marketSummary = snapshot.byMarket[market];
  const health = snapshot.marketHealth[market];
  const marketPositions = snapshot.positions.filter((item) => item.market === market);
  const healthTone =
    health.displayStatus === 'MARKET'
      ? 'bg-emerald-100 text-emerald-700'
      : health.displayStatus === 'SKIPPED'
        ? 'bg-slate-100 text-slate-700'
        : 'bg-rose-100 text-rose-700';

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="p-4">
          <MarketTabs active={routeKey} />
          <div className="mt-4 grid gap-3 text-xs text-slate-600 md:grid-cols-5">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-slate-500">시장 자산</p>
              <p className="text-sm font-semibold text-slate-900">
                {formatCurrency(marketSummary.asset)}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-slate-500">시장 잔고</p>
              <p className="text-sm font-semibold text-slate-900">
                {formatCurrency(marketSummary.cash)}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-slate-500">시장 손익</p>
              <p className="text-sm font-semibold text-slate-900">
                {formatCurrency(marketSummary.pnl)}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-slate-500">시장 수익률</p>
              <p className="text-sm font-semibold text-slate-900">
                {toPercentString(marketSummary.pnlRatePct)}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-slate-500">포지션 수</p>
              <p className="text-sm font-semibold text-slate-900">
                {marketSummary.positionCount}개
              </p>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <Badge variant="secondary" className={healthTone}>
              수집 상태: {health.displayStatus}
            </Badge>
            <Badge variant="secondary" className="bg-slate-100 text-slate-700">
              서비스: {health.service}
            </Badge>
            <span>최근 갱신: {formatLocalDateTime(snapshot.meta.generatedAtUtc)}</span>
            <span>전체 자산: {formatCurrency(snapshot.total.asset)}</span>
          </div>
        </CardContent>
      </Card>

      <RiskAlertsWidget market={market} />
      <TradingSignalsPanel market={market} />

      <SymbolAccordionList
        items={marketPositions}
        page={page}
        openId={openId}
        onPageChange={handlePageChange}
        onOpenChange={handleOpenChange}
      />

      <TradeHistoryTable market={market} />
    </div>
  );
}
