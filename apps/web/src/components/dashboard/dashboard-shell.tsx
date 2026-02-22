'use client';

import * as React from 'react';
import Big from 'big.js';
import { DateTime } from 'luxon';
import { normalizeUtcIso } from '@workspace/shared-utils';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  Activity,
  AlertTriangle,
  Database,
  Filter,
  PlayCircle,
  RefreshCw,
  Search,
  ShieldAlert,
  Wifi,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useRiskEventsQuery } from '@/queries/risk-events';
import { useSnapshotQuery } from '@/queries/snapshot';
import { useTradeHistoryQuery } from '@/queries/trade-history';
import { useTradingSignalsQuery } from '@/queries/trading-signals';
import type { IncidentSeverity } from '@/types/api/risk-events';
import type { TradeExecutionDTO, TradeHistoryTab, TradeStatus } from '@/types/api/trade-history';
import type { SignalQueueStatus } from '@/types/api/trading-signals';
import type {
  DashboardMarketFilter,
  MarketCode,
  StatusFilter,
  SystemStatus,
  TradingMode,
} from '@/types/api/snapshot';
import { formatCurrency, formatLocalDateTime, formatNumber, toPercentString } from './format';
import { MarketTabs } from './market-tabs';
import { ROUTE_TO_MARKET, type DashboardRouteKey } from './types';

type TimeRange = '1H' | '24H' | '7D';
type UiStatusFilter = 'ALL' | StatusFilter;
type HistoryTab = Exclude<TradeHistoryTab, 'ALL' | 'SKIPPED'>;

const MARKET_ORDER: MarketCode[] = ['CRYPTO', 'KR', 'US'];
const MARKET_LABEL: Record<DashboardMarketFilter, string> = {
  ALL: 'ALL',
  CRYPTO: '코인',
  KR: '국장',
  US: '미장',
};
const STATUS_FILTERS: UiStatusFilter[] = ['ALL', 'OK', 'WARN', 'CRITICAL'];
const TIME_RANGE_OPTIONS: TimeRange[] = ['1H', '24H', '7D'];
const TIME_RANGE_TO_HOURS: Record<TimeRange, number> = {
  '1H': 1,
  '24H': 24,
  '7D': 24 * 7,
};

function parseMarketFilter(raw: string | null, fallback: MarketCode): DashboardMarketFilter {
  const normalized = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (normalized === 'ALL') return 'ALL';
  if (normalized === 'CRYPTO') return 'CRYPTO';
  if (normalized === 'KR') return 'KR';
  if (normalized === 'US') return 'US';
  return fallback;
}

function parseTimeRange(raw: string | null): TimeRange {
  const normalized = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (normalized === '1H') return '1H';
  if (normalized === '7D') return '7D';
  return '24H';
}

function parseStatusFilter(raw: string | null): UiStatusFilter {
  const normalized = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (normalized === 'OK') return 'OK';
  if (normalized === 'WARN') return 'WARN';
  if (normalized === 'CRITICAL') return 'CRITICAL';
  return 'ALL';
}

function parseSignalTab(raw: string | null): SignalQueueStatus {
  const normalized = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (normalized === 'EXECUTED') return 'EXECUTED';
  if (normalized === 'REJECTED') return 'REJECTED';
  return 'PENDING';
}

function parseHistoryTab(raw: string | null, marketFilter: DashboardMarketFilter): HistoryTab {
  if (marketFilter === 'CRYPTO') return 'SUCCESS';

  const normalized = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (normalized === 'FAILED') return 'FAILED';
  if (normalized === 'SUCCESS') return 'SUCCESS';
  return 'SUCCESS';
}

function parsePositiveInt(raw: string | null, fallback: number): number {
  const parsed = Number(raw ?? '');
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

function marketStatusTone(status: UiStatusFilter): string {
  if (status === 'CRITICAL') return 'border-rose-300 bg-rose-50 text-rose-700';
  if (status === 'WARN') return 'border-amber-300 bg-amber-50 text-amber-700';
  if (status === 'OK') return 'border-emerald-300 bg-emerald-50 text-emerald-700';
  return 'border-slate-300 bg-slate-100 text-slate-700';
}

function incidentSeverityToStatus(severity: IncidentSeverity): StatusFilter {
  if (severity === 'CRITICAL') return 'CRITICAL';
  if (severity === 'WARN') return 'WARN';
  return 'OK';
}

function tradeStatusTone(status: TradeStatus): string {
  if (status === 'SUCCESS') return 'bg-emerald-100 text-emerald-700';
  if (status === 'SKIPPED') return 'bg-amber-100 text-amber-700';
  if (status === 'PENDING') return 'bg-slate-100 text-slate-700';
  if (status === 'CANCELED') return 'bg-zinc-200 text-zinc-700';
  if (status === 'SYNC_FAILED_DB') return 'bg-violet-100 text-violet-700';
  if (status === 'REJECTED_RISK') return 'bg-amber-100 text-amber-700';
  return 'bg-rose-100 text-rose-700';
}

function tradeStatusLabel(status: TradeStatus): string {
  if (status === 'SUCCESS') return '체결완료';
  if (status === 'SKIPPED') return '스킵';
  if (status === 'FAILED_BROKER') return '브로커 실패';
  if (status === 'REJECTED_RISK') return '리스크 거절';
  if (status === 'SYNC_FAILED_DB') return '동기화 실패';
  if (status === 'CANCELED') return '주문취소';
  return '대기중';
}

function sideLabel(side: 'BUY' | 'SELL'): string {
  return side === 'BUY' ? '매수' : '매도';
}

function signalTypeLabel(type: 'BUY' | 'SELL' | 'HOLD'): string {
  if (type === 'BUY') return '매수';
  if (type === 'SELL') return '매도';
  return '관망';
}

function tradingModeLabel(mode: TradingMode): string {
  if (mode === 'LIVE') return '실거래';
  if (mode === 'DRY_RUN') return '모의운영';
  return '일시정지';
}

function circuitStateLabel(state: SystemStatus['circuitBreaker']['state']): string {
  if (state === 'TRIGGERED') return '트리거됨';
  if (state === 'ON') return '활성';
  return '비활성';
}

function dbSyncLabel(state: SystemStatus['dbSync']['status']): string {
  return state === 'OK' ? '정상' : '저하';
}

function brokerStatusLabel(status: SystemStatus['brokers'][number]['status']): string {
  if (status === 'UP') return '정상';
  if (status === 'DEGRADED') return '지연';
  return '끊김';
}

function incidentSeverityLabel(severity: IncidentSeverity): string {
  if (severity === 'CRITICAL') return '심각';
  if (severity === 'WARN') return '주의';
  return '정보';
}

function incidentTitleLabel(type: string, fallback: string): string {
  if (type === 'CIRCUIT_BREAKER') return '서킷 브레이커 트리거';
  if (type === 'DB_SYNC') return 'DB 동기화 저하';
  if (type === 'BROKER_CONNECTIVITY') return '브로커 연결 문제';
  if (type === 'BROKER_ORDER_FAILURES') return '주문 실패 증가';
  if (type === 'DATA_FRESHNESS') return '데이터 지연';
  if (type === 'RISK_RULE') return '리스크 룰 위반';
  return fallback;
}

function decisionStatusLabel(status: SignalQueueStatus | TradeStatus): string {
  if (status === 'PENDING') return '대기';
  if (status === 'EXECUTED') return '실행';
  if (status === 'REJECTED') return '거절';
  return tradeStatusLabel(status);
}

function tradingModeTone(mode: TradingMode): string {
  if (mode === 'LIVE') return 'bg-emerald-100 text-emerald-700';
  if (mode === 'DRY_RUN') return 'bg-blue-100 text-blue-700';
  return 'bg-slate-200 text-slate-700';
}

function circuitTone(state: SystemStatus['circuitBreaker']['state']): string {
  if (state === 'TRIGGERED') return 'bg-rose-100 text-rose-700';
  if (state === 'ON') return 'bg-amber-100 text-amber-700';
  return 'bg-emerald-100 text-emerald-700';
}

function dbSyncTone(state: SystemStatus['dbSync']['status']): string {
  return state === 'OK' ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700';
}

function systemStateLabel(state: SystemStatus['systemState']): string {
  if (state === 'RUNNING') return '정상';
  if (state === 'GUARD') return '가드';
  return '오류';
}

function systemStateTone(state: SystemStatus['systemState']): string {
  if (state === 'RUNNING') return 'bg-emerald-100 text-emerald-700';
  if (state === 'GUARD') return 'bg-amber-100 text-amber-700';
  return 'bg-rose-100 text-rose-700';
}

function snapshotFreshnessLevelLabel(level: SystemStatus['snapshotFreshness']['level']): string {
  if (level === 'NORMAL') return '정상';
  if (level === 'DELAYED') return '지연';
  if (level === 'WARNING') return '경고';
  return '미확인';
}

function snapshotFreshnessTone(level: SystemStatus['snapshotFreshness']['level']): string {
  if (level === 'NORMAL') return 'bg-emerald-100 text-emerald-700';
  if (level === 'DELAYED') return 'bg-amber-100 text-amber-700';
  if (level === 'WARNING') return 'bg-rose-100 text-rose-700';
  return 'bg-slate-100 text-slate-700';
}

function formatRemainingTime(seconds: number): string {
  if (seconds <= 0) return '0초';
  const minutes = Math.floor(seconds / 60);
  const remainSeconds = seconds % 60;
  if (minutes <= 0) return `${remainSeconds}초`;
  if (minutes < 60) return `${minutes}분 ${remainSeconds}초`;
  const hours = Math.floor(minutes / 60);
  const remainMinutes = minutes % 60;
  return `${hours}시간 ${remainMinutes}분`;
}

function skipReasonLabel(reason: keyof SystemStatus['skipReasonSummary']): string {
  if (reason === 'CONFIDENCE_FILTERED') return '신뢰도 필터';
  if (reason === 'RISK_VALIDATION_FAILED') return '리스크 검증 실패';
  if (reason === 'SYSTEM_GUARD') return '시스템 가드 차단';
  return '쿨다운 진행 중';
}

function parseIsoToMillis(iso: string | null): number {
  if (!iso) return 0;
  const dt = DateTime.fromISO(normalizeUtcIso(iso), { zone: 'utc' });
  if (!dt.isValid) return 0;
  return dt.toMillis();
}

function metricTone(value: string | null): string {
  if (value === null) return 'text-slate-500';
  try {
    return new Big(value).gte(0) ? 'text-emerald-600' : 'text-rose-600';
  } catch {
    return 'text-slate-500';
  }
}

function statusFilterLabel(filter: UiStatusFilter): string {
  if (filter === 'ALL') return '전체';
  if (filter === 'OK') return '정상';
  if (filter === 'WARN') return '주의';
  return '심각';
}

function marketHealthLabel(status: UiStatusFilter): string {
  if (status === 'OK') return '정상';
  if (status === 'WARN') return '주의';
  if (status === 'CRITICAL') return '심각';
  return '전체';
}

export function DashboardShell({ routeKey }: { routeKey: DashboardRouteKey }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const defaultMarket = ROUTE_TO_MARKET[routeKey];
  const marketFilter = parseMarketFilter(searchParams.get('market'), defaultMarket);
  const timeRange = parseTimeRange(searchParams.get('range'));
  const statusFilter = parseStatusFilter(searchParams.get('status'));
  const signalTab = parseSignalTab(searchParams.get('signalTab'));
  const historyTab = parseHistoryTab(searchParams.get('historyTab'), marketFilter);
  const page = parsePositiveInt(searchParams.get('page'), 1);
  const searchKeyword = (searchParams.get('q') ?? '').trim();
  const openTradeId = searchParams.get('openTrade');

  const [searchDraft, setSearchDraft] = React.useState(searchKeyword);

  React.useEffect(() => {
    setSearchDraft(searchKeyword);
  }, [searchKeyword]);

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

  const queryMarket = marketFilter === 'ALL' ? undefined : marketFilter;
  const isCryptoView = queryMarket === 'CRYPTO';
  const rangeHours = TIME_RANGE_TO_HOURS[timeRange];

  const snapshotQuery = useSnapshotQuery({ refetchInterval: 30_000 });
  const riskQuery = useRiskEventsQuery({
    market: queryMarket,
    hours: rangeHours,
    refetchInterval: 30_000,
  });
  const signalsQuery = useTradingSignalsQuery({
    market: queryMarket,
    minConfidence: 0,
    refetchInterval: 15_000,
  });
  const historyQuery = useTradeHistoryQuery({
    market: queryMarket,
    status: isCryptoView ? 'SUCCESS' : undefined,
    tab: historyTab,
    q: searchKeyword || undefined,
    page,
    pageSize: 12,
    refetchInterval: 30_000,
  });

  if (snapshotQuery.isLoading) {
    return (
      <Card className="border-slate-300/80 bg-slate-950/5">
        <CardContent className="p-8 text-center text-sm text-slate-600">
          운영 스냅샷을 불러오는 중입니다...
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
  const selectedMarkets = marketFilter === 'ALL' ? MARKET_ORDER : [marketFilter];

  const filteredPositions = snapshot.positions.filter((position) => {
    if (!selectedMarkets.includes(position.market)) return false;
    if (!searchKeyword) return true;
    return position.symbol.toUpperCase().includes(searchKeyword.toUpperCase());
  });

  const latestSignalBySymbol = new Map<string, { target: string; stop: string }>();
  (signalsQuery.data?.signals ?? []).forEach((signal) => {
    if (latestSignalBySymbol.has(signal.symbol)) return;
    latestSignalBySymbol.set(signal.symbol, {
      target: signal.target_price,
      stop: signal.stop_loss,
    });
  });

  const incidents = (riskQuery.data?.incidents ?? []).filter((incident) => {
    if (marketFilter !== 'ALL' && incident.market !== marketFilter && incident.market !== 'ALL') {
      return false;
    }
    if (statusFilter === 'ALL') return true;
    return incidentSeverityToStatus(incident.severity) === statusFilter;
  });
  const visibleIncidents = [...incidents]
    .sort((a, b) => parseIsoToMillis(b.last_triggered_at) - parseIsoToMillis(a.last_triggered_at))
    .slice(0, isCryptoView ? 2 : 8);

  const signalCounts = (signalsQuery.data?.signals ?? []).reduce(
    (acc, signal) => {
      if (marketFilter !== 'ALL' && signal.market !== marketFilter) return acc;
      acc[signal.queue_status] += 1;
      return acc;
    },
    {
      PENDING: 0,
      EXECUTED: 0,
      REJECTED: 0,
    },
  );

  const queueSignals = (signalsQuery.data?.signals ?? []).filter((signal) => {
    if (marketFilter !== 'ALL' && signal.market !== marketFilter) return false;
    return signal.queue_status === signalTab;
  });

  const tradeRows = (historyQuery.data?.trades ?? []).filter(
    (trade) => trade.trade_status !== 'SKIPPED',
  );
  const riskDecisions = [
    ...queueSignals
      .filter((signal) => signal.risk_decision || signal.decision_summary)
      .slice(0, 6)
      .map((signal) => ({
        id: `signal-${signal.id}`,
        symbol: signal.symbol,
        summary: signal.risk_decision ?? signal.decision_summary ?? '-',
        status: signal.queue_status,
        createdAt: signal.created_at,
      })),
    ...tradeRows
      .filter((trade) => trade.risk_decision_summary)
      .slice(0, 6)
      .map((trade) => ({
        id: `trade-${trade.id}`,
        symbol: trade.symbol,
        summary: trade.risk_decision_summary ?? '-',
        status: trade.trade_status,
        createdAt: trade.created_at,
      })),
  ]
    .sort((a, b) => parseIsoToMillis(b.createdAt) - parseIsoToMillis(a.createdAt))
    .slice(0, 8);

  const selectedTrade: TradeExecutionDTO | null = openTradeId
    ? (tradeRows.find((trade) => trade.id === openTradeId) ?? null)
    : null;

  const combinedAsset = selectedMarkets.reduce(
    (acc, market) => acc.plus(snapshot.byMarket[market].asset),
    new Big(0),
  );
  const dailyPerformance = snapshot.performance.DAILY;
  const cooldownDetail =
    snapshot.systemStatus.circuitBreaker.cooldownRemainingSec > 0
      ? `쿨다운 ${formatRemainingTime(snapshot.systemStatus.circuitBreaker.cooldownRemainingSec)} 남음`
      : '쿨다운 없음';
  const skipReasonSummaryEntries = (
    Object.entries(snapshot.systemStatus.skipReasonSummary) as Array<
      [keyof SystemStatus['skipReasonSummary'], number]
    >
  ).sort((a, b) => b[1] - a[1]);
  const signalQueueCard = (
    <Card className="border-slate-300/80 bg-white">
      <CardHeader className="pb-1">
        <CardTitle className="text-base">AI 매매신호 큐</CardTitle>
      </CardHeader>
      <CardContent className="p-4">
        <Tabs
          value={signalTab}
          onValueChange={(value) => updateSearch({ signalTab: value, openTrade: null })}
        >
          <TabsList>
            <TabsTrigger value="PENDING">대기 ({signalCounts.PENDING})</TabsTrigger>
            <TabsTrigger value="EXECUTED">실행 ({signalCounts.EXECUTED})</TabsTrigger>
            <TabsTrigger value="REJECTED">거절 ({signalCounts.REJECTED})</TabsTrigger>
          </TabsList>
          {(['PENDING', 'EXECUTED', 'REJECTED'] as SignalQueueStatus[]).map((tab) => (
            <TabsContent key={tab} value={tab}>
              <div className="max-h-[280px] space-y-2 overflow-y-auto pr-1">
                {queueSignals
                  .filter((signal) => signal.queue_status === tab)
                  .slice(0, 20)
                  .map((signal) => (
                    <div key={signal.id} className="rounded-lg border border-slate-200 p-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <p className="font-semibold text-slate-900">{signal.symbol}</p>
                        <Badge
                          variant="secondary"
                          className={
                            signal.signal_type === 'BUY'
                              ? 'bg-emerald-100 text-emerald-700'
                              : signal.signal_type === 'SELL'
                                ? 'bg-rose-100 text-rose-700'
                                : 'bg-slate-100 text-slate-700'
                          }
                        >
                          {signalTypeLabel(signal.signal_type)}
                        </Badge>
                      </div>
                      <p className="pt-1 text-slate-600">
                        신뢰도 {formatNumber((signal.confidence ?? 0) * 100, 1)}% · 진입가{' '}
                        {formatCurrency(signal.entry_price)}
                      </p>
                      <p className="text-slate-600">
                        {signal.reason ?? signal.reject_reason ?? '-'}
                      </p>
                    </div>
                  ))}
                {queueSignals.filter((signal) => signal.queue_status === tab).length === 0 && (
                  <p className="py-4 text-center text-xs text-slate-500">데이터 없음</p>
                )}
              </div>
            </TabsContent>
          ))}
        </Tabs>
      </CardContent>
    </Card>
  );

  return (
    <TooltipProvider>
      <div className="space-y-4">
        <Card className="border-slate-300/80 bg-linear-to-r from-slate-950 to-slate-900 text-slate-100 shadow-lg">
          <CardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-[11px] tracking-[0.2em] text-slate-400 uppercase">운영 관제</p>
                <h2 className="text-xl font-semibold tracking-tight">운영 상태 바</h2>
              </div>
              <Badge variant="secondary" className="bg-slate-200/15 text-slate-100">
                <RefreshCw className="size-3" />
                30초 자동 갱신
              </Badge>
            </div>

            <Separator className="bg-slate-700/70" />

            <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-5">
              <StatusCell
                icon={<Activity className="size-3.5" />}
                label="시스템 상태"
                value={systemStateLabel(snapshot.systemStatus.systemState)}
                className={systemStateTone(snapshot.systemStatus.systemState)}
                detail="RUNNING/GUARD/ERROR로 운영 상태를 요약합니다."
              />
              <StatusCell
                icon={<Activity className="size-3.5" />}
                label="운용 모드"
                value={tradingModeLabel(snapshot.systemStatus.tradingMode)}
                className={tradingModeTone(snapshot.systemStatus.tradingMode)}
                detail="worker_status와 최근 체결 메타데이터를 함께 사용해 계산한 운용 상태입니다."
              />
              <StatusCell
                icon={<ShieldAlert className="size-3.5" />}
                label="서킷 브레이커"
                value={`${circuitStateLabel(snapshot.systemStatus.circuitBreaker.state)} / ${cooldownDetail}`}
                className={circuitTone(snapshot.systemStatus.circuitBreaker.state)}
                detail={
                  snapshot.systemStatus.circuitBreaker.reason
                    ? `${snapshot.systemStatus.circuitBreaker.reason} (${formatLocalDateTime(
                        snapshot.systemStatus.circuitBreaker.triggeredAtUtc,
                      )})`
                    : snapshot.systemStatus.circuitBreaker.cooldownUntilUtc
                      ? `cooldown until ${formatLocalDateTime(snapshot.systemStatus.circuitBreaker.cooldownUntilUtc)}`
                      : '최근 트리거 이벤트 없음'
                }
              />
              <StatusCell
                icon={<Database className="size-3.5" />}
                label="전체 자산"
                value={formatCurrency(snapshot.total.asset)}
                className="bg-sky-100 text-sky-800"
                detail={`현금 ${formatCurrency(snapshot.total.cash)} / 투자금 ${formatCurrency(snapshot.total.invested)}`}
              />
              <StatusCell
                icon={<Activity className="size-3.5" />}
                label="오늘 손익"
                value={`${formatCurrency(dailyPerformance.pnlAmount)} (${toPercentString(dailyPerformance.pnlRatePct)})`}
                className={metricTone(dailyPerformance.pnlAmount)}
                detail={`거래 ${dailyPerformance.totalTrades}건 / 승 ${dailyPerformance.winTrades} / 패 ${dailyPerformance.lossTrades}`}
              />
              <StatusCell
                icon={<RefreshCw className="size-3.5" />}
                label="마지막 데이터 수집"
                value={formatLocalDateTime(snapshot.systemStatus.timeline.lastDataCollectedAtUtc)}
                className="bg-slate-100 text-slate-700"
                detail="collector 기준 최신 이벤트 시각"
              />
              <StatusCell
                icon={<RefreshCw className="size-3.5" />}
                label="마지막 신호 생성"
                value={formatLocalDateTime(snapshot.systemStatus.timeline.lastSignalGeneratedAtUtc)}
                className="bg-slate-100 text-slate-700"
                detail="trading_signals 최신 생성 시각"
              />
              <StatusCell
                icon={<RefreshCw className="size-3.5" />}
                label="마지막 주문 실행"
                value={formatLocalDateTime(snapshot.systemStatus.timeline.lastOrderExecutedAtUtc)}
                className="bg-slate-100 text-slate-700"
                detail="trades 최신 실행 시각"
              />
              <StatusCell
                icon={<AlertTriangle className="size-3.5" />}
                label="스냅샷 신선도"
                value={
                  snapshot.systemStatus.snapshotFreshness.ageSec === null
                    ? snapshotFreshnessLevelLabel(snapshot.systemStatus.snapshotFreshness.level)
                    : `${snapshot.systemStatus.snapshotFreshness.ageSec}초 (${snapshotFreshnessLevelLabel(snapshot.systemStatus.snapshotFreshness.level)})`
                }
                className={snapshotFreshnessTone(snapshot.systemStatus.snapshotFreshness.level)}
                detail={`체크 시각 ${formatLocalDateTime(snapshot.systemStatus.snapshotFreshness.checkedAtUtc)}`}
              />
              <StatusCell
                icon={<Database className="size-3.5" />}
                label="DB 동기화"
                value={dbSyncLabel(snapshot.systemStatus.dbSync.status)}
                className={dbSyncTone(snapshot.systemStatus.dbSync.status)}
                detail={`${snapshot.systemStatus.dbSync.reason} / ${formatLocalDateTime(
                  snapshot.systemStatus.dbSync.checkedAtUtc,
                )}`}
              />
              <StatusCell
                icon={<Wifi className="size-3.5" />}
                label="브로커 연결"
                value={snapshot.systemStatus.brokers
                  .map((broker) => `${broker.broker}:${brokerStatusLabel(broker.status)}`)
                  .join(' · ')}
                className="bg-slate-100 text-slate-700"
                detail={snapshot.systemStatus.brokers
                  .map(
                    (broker) =>
                      `${broker.broker} ${brokerStatusLabel(broker.status)} (${formatLocalDateTime(
                        broker.lastSuccessAtUtc,
                      )}) - ${broker.message}`,
                  )
                  .join(' | ')}
              />
            </div>
          </CardContent>
        </Card>

        <Card className="border-slate-300/80 bg-white/90">
          <CardContent className="space-y-3 p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold tracking-wide text-slate-700 uppercase">
                시장별 스냅샷
              </h3>
              <Badge variant="secondary" className="bg-slate-100 text-slate-700">
                총 자산 {formatCurrency(combinedAsset.toFixed(2))}
              </Badge>
            </div>
            <div className="grid gap-2 md:grid-cols-3">
              {MARKET_ORDER.map((market) => {
                const summary = snapshot.byMarket[market];
                const health = snapshot.marketHealth[market];
                const selected = marketFilter === market;
                const healthStatus: UiStatusFilter =
                  health.healthy && health.displayStatus !== 'STOP'
                    ? 'OK'
                    : health.displayStatus === 'STOP'
                      ? 'CRITICAL'
                      : 'WARN';

                return (
                  <button
                    type="button"
                    key={market}
                    className={`rounded-xl border p-3 text-left transition-colors ${
                      selected
                        ? 'border-slate-900 bg-slate-900 text-slate-100'
                        : healthStatus === 'CRITICAL'
                          ? 'border-rose-300 bg-rose-50'
                          : healthStatus === 'WARN'
                            ? 'border-amber-300 bg-amber-50'
                            : 'border-emerald-300 bg-emerald-50'
                    }`}
                    onClick={() =>
                      updateSearch({
                        market,
                        page: null,
                        openTrade: null,
                      })
                    }
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-semibold">{MARKET_LABEL[market]}</p>
                      <Badge
                        variant="secondary"
                        className={
                          selected ? 'bg-white/20 text-white' : marketStatusTone(healthStatus)
                        }
                      >
                        {marketHealthLabel(healthStatus)}
                      </Badge>
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-x-2 gap-y-1 text-[11px] leading-4">
                      <p>평가자산: {formatCurrency(summary.asset)}</p>
                      <p>현금: {formatCurrency(summary.cash)}</p>
                      <p>노출도: {toPercentString(summary.weightPct)}</p>
                      <p>보유수: {summary.positionCount}</p>
                      <p className={metricTone(summary.pnl)}>
                        당일손익: {formatCurrency(summary.pnl)}
                      </p>
                      <p>갱신시각: {formatLocalDateTime(health.lastEventAtUtc)}</p>
                    </div>
                  </button>
                );
              })}
            </div>
          </CardContent>
        </Card>

        <Card className="border-slate-300/80 bg-white">
          <CardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <Filter className="size-4 text-slate-500" />
              <span className="text-sm font-semibold text-slate-900">전역 필터</span>
            </div>

            <div className="grid gap-3 lg:grid-cols-[1fr_auto_auto]">
              <form
                className="flex items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  updateSearch({
                    q: searchDraft.trim().length ? searchDraft.trim() : null,
                    page: null,
                    openTrade: null,
                  });
                }}
              >
                <Input
                  value={searchDraft}
                  onChange={(event) => setSearchDraft(event.target.value)}
                  placeholder="심볼 / 주문ID / 거래ID"
                  aria-label="심볼 또는 거래 ID 검색"
                  className="h-8"
                />
                <Button type="submit" size="sm" variant="secondary" className="gap-1">
                  <Search className="size-3.5" />
                  검색
                </Button>
              </form>

              <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
                {(['ALL', ...MARKET_ORDER] as DashboardMarketFilter[]).map((market) => (
                  <Button
                    key={market}
                    type="button"
                    size="xs"
                    variant={marketFilter === market ? 'default' : 'ghost'}
                    onClick={() =>
                      updateSearch({
                        market: market === defaultMarket ? null : market,
                        page: null,
                        openTrade: null,
                      })
                    }
                  >
                    {MARKET_LABEL[market]}
                  </Button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
                {TIME_RANGE_OPTIONS.map((option) => (
                  <Button
                    key={option}
                    type="button"
                    size="xs"
                    variant={timeRange === option ? 'default' : 'ghost'}
                    onClick={() => updateSearch({ range: option })}
                  >
                    {option}
                  </Button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
              {STATUS_FILTERS.map((option) => (
                <Button
                  key={option}
                  type="button"
                  size="xs"
                  variant={statusFilter === option ? 'default' : 'ghost'}
                  onClick={() => updateSearch({ status: option === 'ALL' ? null : option })}
                >
                  {statusFilterLabel(option)}
                </Button>
              ))}
            </div>

            <MarketTabs active={routeKey} />
          </CardContent>
        </Card>

        <div className="grid gap-4 xl:grid-cols-12">
          <div className="space-y-4 xl:col-span-7">
            <Card className="border-slate-300/80 bg-white">
              <CardHeader className="pb-1">
                <CardTitle className="text-base">현재 보유 종목</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 p-4">
                {filteredPositions.length === 0 ? (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
                    <p className="font-semibold">포지션이 비어 있습니다.</p>
                    <p className="pt-1 text-xs">
                      {snapshot.systemStatus.dbSync.status === 'DEGRADED'
                        ? `DB 동기화 저하: ${snapshot.systemStatus.dbSync.reason}`
                        : '브로커 잔고 기준 보유 자산과 positions 테이블 동기화를 확인하세요.'}
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <Table className="min-w-[760px] text-xs">
                      <TableHeader>
                        <TableRow className="border-b border-slate-200 text-slate-500 hover:bg-transparent">
                          <TableHead className="py-2">종목</TableHead>
                          <TableHead className="py-2 text-right">수량</TableHead>
                          <TableHead className="py-2 text-right">평균단가</TableHead>
                          <TableHead className="py-2 text-right">현재가</TableHead>
                          <TableHead className="py-2 text-right">미실현손익</TableHead>
                          <TableHead className="py-2 text-right">수수료반영손익</TableHead>
                          <TableHead className="py-2">보호전략</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredPositions.slice(0, 18).map((position) => {
                          const protection = latestSignalBySymbol.get(position.symbol);
                          const isPriceUnavailable = position.priceAvailable === false;
                          const isCostBasisUnknown = position.costBasisKnown === false;
                          const avgPriceText = isCostBasisUnknown
                            ? '평단 미확인'
                            : formatCurrency(position.avgPrice);
                          const currentPriceText = isPriceUnavailable
                            ? '거래지원종료(시세없음)'
                            : formatCurrency(position.currentPrice);
                          const unrealizedPnlText =
                            position.unrealizedPnl !== null
                              ? formatCurrency(position.unrealizedPnl)
                              : isPriceUnavailable || isCostBasisUnknown
                                ? (position.note ?? 'N/A')
                                : 'N/A';
                          return (
                            <TableRow key={position.id} className="align-top">
                              <TableCell className="py-2 font-semibold text-slate-900">
                                {position.symbol}
                              </TableCell>
                              <TableCell className="py-2 text-right text-slate-700">
                                {formatNumber(position.qty, 4)}
                              </TableCell>
                              <TableCell className="py-2 text-right text-slate-700">
                                {avgPriceText}
                              </TableCell>
                              <TableCell className="py-2 text-right text-slate-700">
                                {currentPriceText}
                              </TableCell>
                              <TableCell
                                className={`py-2 text-right font-semibold ${metricTone(position.unrealizedPnl)}`}
                              >
                                {unrealizedPnlText}
                              </TableCell>
                              <TableCell
                                className={`py-2 text-right font-semibold ${metricTone(position.pnl)}`}
                              >
                                {formatCurrency(position.pnl)}
                              </TableCell>
                              <TableCell className="py-2 text-slate-700">
                                {protection
                                  ? `TP ${formatCurrency(protection.target)} / SL ${formatCurrency(protection.stop)}`
                                  : '-'}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>

            {isCryptoView && signalQueueCard}

            <Card className="border-slate-300/80 bg-white">
              <CardHeader className="pb-1">
                <CardTitle className="text-base">최근 주문</CardTitle>
              </CardHeader>
              <CardContent className="p-4">
                <div className="overflow-x-auto">
                  <Table className="min-w-[700px] text-xs">
                    <TableHeader>
                      <TableRow className="border-b border-slate-200 text-slate-500 hover:bg-transparent">
                        <TableHead className="py-2">시간</TableHead>
                        <TableHead className="py-2">종목</TableHead>
                        <TableHead className="py-2">구분</TableHead>
                        <TableHead className="py-2 text-right">수량</TableHead>
                        <TableHead className="py-2 text-right">요청가</TableHead>
                        <TableHead className="py-2">상태</TableHead>
                        <TableHead className="py-2">사유</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {tradeRows.slice(0, 10).map((trade) => (
                        <TableRow key={trade.id}>
                          <TableCell className="py-2 text-slate-600">
                            {formatLocalDateTime(trade.created_at)}
                          </TableCell>
                          <TableCell className="py-2 font-semibold text-slate-900">
                            {trade.symbol}
                          </TableCell>
                          <TableCell className="py-2">
                            <Badge
                              variant="secondary"
                              className={
                                trade.side === 'BUY'
                                  ? 'bg-emerald-100 text-emerald-700'
                                  : 'bg-rose-100 text-rose-700'
                              }
                            >
                              {sideLabel(trade.side)}
                            </Badge>
                          </TableCell>
                          <TableCell className="py-2 text-right text-slate-700">
                            {formatNumber(trade.quantity, 4)}
                          </TableCell>
                          <TableCell className="py-2 text-right text-slate-700">
                            {formatCurrency(
                              trade.requested_price === null
                                ? null
                                : String(trade.requested_price.toFixed(2)),
                            )}
                          </TableCell>
                          <TableCell className="py-2">
                            <Badge
                              variant="secondary"
                              className={tradeStatusTone(trade.trade_status)}
                            >
                              {tradeStatusLabel(trade.trade_status)}
                            </Badge>
                          </TableCell>
                          <TableCell className="py-2 text-slate-600">
                            {trade.error_summary ? (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <button
                                    type="button"
                                    className="truncate text-left underline decoration-dotted"
                                  >
                                    {trade.error_summary}
                                  </button>
                                </TooltipTrigger>
                                <TooltipContent>{trade.error_summary}</TooltipContent>
                              </Tooltip>
                            ) : (
                              '-'
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
          </div>

          <div className="space-y-4 xl:col-span-5">
            <Card className="border-slate-300/80 bg-white">
              <CardHeader className="pb-1">
                <CardTitle className="text-base">시스템 헬스</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 p-4 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">DB 연결 상태</span>
                  <Badge
                    variant="secondary"
                    className={
                      snapshot.systemStatus.systemHealth.dbConnection === 'UP'
                        ? 'bg-emerald-100 text-emerald-700'
                        : 'bg-rose-100 text-rose-700'
                    }
                  >
                    {snapshot.systemStatus.systemHealth.dbConnection === 'UP' ? '정상' : '저하'}
                  </Badge>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">메모리 사용량</span>
                  <span className="font-medium text-slate-900">
                    {snapshot.systemStatus.systemHealth.memoryUsageMb === null
                      ? 'N/A'
                      : `${formatNumber(snapshot.systemStatus.systemHealth.memoryUsageMb, 1)} MB`}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">최근 오류(24시간)</span>
                  <span
                    className={
                      snapshot.systemStatus.systemHealth.recentErrorCount24h > 0
                        ? 'font-semibold text-rose-600'
                        : 'font-semibold text-emerald-600'
                    }
                  >
                    {snapshot.systemStatus.systemHealth.recentErrorCount24h}건
                  </span>
                </div>
              </CardContent>
            </Card>

            <Card className="border-slate-300/80 bg-white">
              <CardHeader className="pb-1">
                <CardTitle className="text-base">실행 차단 사유 집계 (24시간)</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 p-4">
                {skipReasonSummaryEntries.every((entry) => entry[1] === 0) ? (
                  <p className="text-xs text-slate-500">
                    집계 데이터가 없습니다. `trade_signal_drop_events` 적재 후 표시됩니다.
                  </p>
                ) : (
                  skipReasonSummaryEntries.map(([reason, count]) => (
                    <div
                      key={reason}
                      className="flex items-center justify-between rounded-lg border border-slate-200 p-2 text-sm"
                    >
                      <span className="text-slate-700">{skipReasonLabel(reason)}</span>
                      <Badge variant="secondary" className="bg-slate-100 text-slate-700">
                        {count}건
                      </Badge>
                    </div>
                  ))
                )}
              </CardContent>
            </Card>

            <Card className="border-slate-300/80 bg-white">
              <CardHeader className="pb-1">
                <CardTitle className="text-base">리스크 알림</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 p-4">
                {incidents.length === 0 ? (
                  <p className="text-xs text-slate-500">표시할 인시던트가 없습니다.</p>
                ) : (
                  visibleIncidents.map((incident) => (
                    <div
                      key={incident.id}
                      className="rounded-xl border border-slate-200 bg-slate-50 p-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-sm font-semibold text-slate-900">
                            {incidentTitleLabel(incident.type, incident.title)}
                          </p>
                          <p className="pt-1 text-xs text-slate-600">{incident.summary}</p>
                        </div>
                        <Badge
                          variant="secondary"
                          className={
                            incident.severity === 'CRITICAL'
                              ? 'bg-rose-100 text-rose-700'
                              : incident.severity === 'WARN'
                                ? 'bg-amber-100 text-amber-700'
                                : 'bg-slate-100 text-slate-700'
                          }
                        >
                          {incidentSeverityLabel(incident.severity)}
                        </Badge>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1 text-[11px] text-slate-600">
                        <Badge variant="secondary" className="bg-slate-100 text-slate-700">
                          {incident.count}건
                        </Badge>
                        <span>오류 {incident.error_count}</span>
                        <span>최근 {formatLocalDateTime(incident.last_triggered_at)}</span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1">
                        <Button type="button" size="xs" variant="secondary">
                          확인
                        </Button>
                        <Button type="button" size="xs" variant="secondary">
                          30분 음소거
                        </Button>
                        <Button type="button" size="xs" variant="outline" className="gap-1">
                          <PlayCircle className="size-3" />
                          {incident.playbook_path ? '플레이북 실행' : '플레이북 없음'}
                        </Button>
                      </div>
                    </div>
                  ))
                )}
              </CardContent>
            </Card>

            {!isCryptoView && signalQueueCard}

            <Card className="border-slate-300/80 bg-white">
              <CardHeader className="pb-1">
                <CardTitle className="text-base">리스크 판단 로그</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 p-4">
                {riskDecisions.length === 0 ? (
                  <p className="text-xs text-slate-500">리스크 검증 로그가 없습니다.</p>
                ) : (
                  riskDecisions.map((decision) => (
                    <details
                      key={decision.id}
                      className="rounded-lg border border-slate-200 p-2 text-xs"
                    >
                      <summary className="cursor-pointer font-medium text-slate-900">
                        {decision.symbol} · {decisionStatusLabel(decision.status)}
                      </summary>
                      <p className="pt-2 text-slate-700">{decision.summary}</p>
                      <p className="pt-1 text-[11px] text-slate-500">
                        {formatLocalDateTime(decision.createdAt)}
                      </p>
                    </details>
                  ))
                )}
              </CardContent>
            </Card>
          </div>
        </div>

        <Card className="border-slate-300/80 bg-white">
          <CardHeader className="pb-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-base">거래 히스토리</CardTitle>
              {!isCryptoView ? (
                <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
                  {(['SUCCESS', 'FAILED'] as HistoryTab[]).map((tab) => (
                    <Button
                      key={tab}
                      type="button"
                      size="xs"
                      variant={historyTab === tab ? 'default' : 'ghost'}
                      onClick={() => updateSearch({ historyTab: tab, page: null, openTrade: null })}
                    >
                      {tab === 'SUCCESS' ? '성공' : '실패'}
                    </Button>
                  ))}
                </div>
              ) : (
                <Badge variant="secondary" className="bg-emerald-100 text-emerald-700">
                  체결완료만 표시
                </Badge>
              )}
            </div>
          </CardHeader>
          <CardContent className="p-4">
            <div className="overflow-x-auto">
              <Table className="min-w-[980px] text-xs">
                <TableHeader>
                  <TableRow className="border-b border-slate-200 text-slate-500 hover:bg-transparent">
                    <TableHead className="py-2">시간</TableHead>
                    <TableHead className="py-2">시장</TableHead>
                    <TableHead className="py-2">종목</TableHead>
                    <TableHead className="py-2">구분</TableHead>
                    <TableHead className="py-2 text-right">수량</TableHead>
                    <TableHead className="py-2 text-right">요청가 / 체결가</TableHead>
                    <TableHead className="py-2">상태</TableHead>
                    <TableHead className="py-2 text-right">손익</TableHead>
                    <TableHead className="py-2">오류 / 종료사유</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {tradeRows.map((trade) => (
                    <TableRow
                      key={trade.id}
                      className="cursor-pointer border-b border-slate-100 hover:bg-slate-50"
                      onClick={() => updateSearch({ openTrade: trade.id })}
                    >
                      <TableCell className="py-2 text-slate-600">
                        {formatLocalDateTime(trade.created_at)}
                      </TableCell>
                      <TableCell className="py-2 text-slate-600">{trade.market ?? '-'}</TableCell>
                      <TableCell className="py-2 font-semibold text-slate-900">
                        {trade.symbol}
                      </TableCell>
                      <TableCell className="py-2">
                        <Badge
                          variant="secondary"
                          className={
                            trade.side === 'BUY'
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-rose-100 text-rose-700'
                          }
                        >
                          {sideLabel(trade.side)}
                        </Badge>
                      </TableCell>
                      <TableCell className="py-2 text-right text-slate-700">
                        {formatNumber(trade.executed_qty, 4)}
                      </TableCell>
                      <TableCell className="py-2 text-right text-slate-700">
                        {formatCurrency(
                          trade.requested_price === null
                            ? null
                            : String(trade.requested_price.toFixed(2)),
                        )}{' '}
                        / {formatCurrency(String(trade.executed_price.toFixed(2)))}
                      </TableCell>
                      <TableCell className="py-2">
                        <Badge variant="secondary" className={tradeStatusTone(trade.trade_status)}>
                          {tradeStatusLabel(trade.trade_status)}
                        </Badge>
                      </TableCell>
                      <TableCell
                        className={`py-2 text-right font-semibold ${trade.pnl_amount === null ? 'text-slate-500' : trade.pnl_amount >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}
                      >
                        {trade.pnl_amount === null
                          ? '-'
                          : formatCurrency(trade.pnl_amount.toFixed(2))}
                      </TableCell>
                      <TableCell className="py-2 text-slate-600">
                        {trade.outcome ? `종료사유 ${trade.outcome}` : (trade.error_summary ?? '-')}
                        {trade.no_protection && (
                          <Badge variant="secondary" className="ml-2 bg-amber-100 text-amber-700">
                            보호전략 없음
                          </Badge>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                  {tradeRows.length === 0 && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={9} className="py-8 text-center text-sm text-slate-500">
                        거래 내역이 없습니다.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>

            <div className="mt-3 flex items-center justify-between text-xs text-slate-600">
              <span>
                총 {historyQuery.data?.meta.total ?? 0}건 / 페이지{' '}
                {historyQuery.data?.meta.page ?? 1}
              </span>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={page <= 1}
                  onClick={() =>
                    updateSearch({ page: String(Math.max(1, page - 1)), openTrade: null })
                  }
                >
                  이전
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!historyQuery.data?.meta.hasMore}
                  onClick={() => updateSearch({ page: String(page + 1), openTrade: null })}
                >
                  다음
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

        {selectedTrade && (
          <div
            className="fixed inset-0 z-50 flex justify-end bg-slate-950/35 p-3"
            role="dialog"
            aria-modal="true"
          >
            <div className="h-full w-full max-w-xl overflow-y-auto rounded-2xl border border-slate-300 bg-white shadow-xl">
              <div className="sticky top-0 flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3">
                <div>
                  <p className="text-sm font-semibold text-slate-900">거래 상세</p>
                  <p className="text-xs text-slate-500">
                    {selectedTrade.symbol} · {tradeStatusLabel(selectedTrade.trade_status)}
                  </p>
                </div>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  onClick={() => updateSearch({ openTrade: null })}
                >
                  <X className="size-4" />
                </Button>
              </div>

              <div className="space-y-3 p-4 text-xs">
                <InfoRow label="시간" value={formatLocalDateTime(selectedTrade.created_at)} />
                <InfoRow label="추적 ID" value={selectedTrade.trace_id ?? '-'} />
                <InfoRow
                  label="시장 / 브로커"
                  value={`${selectedTrade.market ?? '-'} / ${selectedTrade.broker}`}
                />
                <InfoRow
                  label="진입가 / TP / SL / 종료가"
                  value={`${formatCurrency(
                    selectedTrade.entry_price === null
                      ? null
                      : selectedTrade.entry_price.toFixed(2),
                  )} / ${formatCurrency(
                    selectedTrade.target_price === null
                      ? null
                      : selectedTrade.target_price.toFixed(2),
                  )} / ${formatCurrency(
                    selectedTrade.stop_price === null ? null : selectedTrade.stop_price.toFixed(2),
                  )} / ${formatCurrency(
                    selectedTrade.exit_price === null ? null : selectedTrade.exit_price.toFixed(2),
                  )}`}
                />
                <InfoRow label="종료 사유" value={selectedTrade.outcome ?? '-'} />
                <InfoRow label="오류 요약" value={selectedTrade.error_summary ?? '-'} />
                <InfoRow label="리스크 판단" value={selectedTrade.risk_decision_summary ?? '-'} />

                <section>
                  <p className="mb-1 font-semibold text-slate-800">요청 Payload</p>
                  <pre className="overflow-x-auto rounded-lg bg-slate-950 p-3 text-[11px] text-slate-100">
                    {JSON.stringify(selectedTrade.request_payload ?? {}, null, 2)}
                  </pre>
                </section>

                <section>
                  <p className="mb-1 font-semibold text-slate-800">브로커 응답</p>
                  <pre className="overflow-x-auto rounded-lg bg-slate-900 p-3 text-[11px] text-slate-100">
                    {JSON.stringify(selectedTrade.broker_response ?? {}, null, 2)}
                  </pre>
                </section>

                <section>
                  <p className="mb-1 font-semibold text-slate-800">원본 Metadata</p>
                  <pre className="overflow-x-auto rounded-lg bg-slate-100 p-3 text-[11px] text-slate-800">
                    {JSON.stringify(selectedTrade.metadata, null, 2)}
                  </pre>
                </section>
              </div>
            </div>
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}

function StatusCell({
  icon,
  label,
  value,
  className,
  detail,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  className: string;
  detail: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="rounded-xl border border-slate-700/70 bg-slate-900/60 p-2 text-left transition-colors hover:bg-slate-900"
        >
          <p className="flex items-center gap-1 text-[11px] text-slate-400">
            {icon}
            {label}
          </p>
          <Badge variant="secondary" className={`mt-1 ${className}`}>
            {value}
          </Badge>
        </button>
      </TooltipTrigger>
      <TooltipContent>{detail}</TooltipContent>
    </Tooltip>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[120px_1fr]">
      <p className="text-slate-500">{label}</p>
      <p className="font-medium text-slate-900">{value}</p>
    </div>
  );
}
