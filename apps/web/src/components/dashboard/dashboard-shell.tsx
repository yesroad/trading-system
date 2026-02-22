'use client';

import * as React from 'react';
import Big from 'big.js';
import { DateTime } from 'luxon';
import { Clock3, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { useRiskEventsQuery } from '@/queries/risk-events';
import { useSnapshotQuery } from '@/queries/snapshot';
import { useTradeHistoryQuery } from '@/queries/trade-history';
import { useTradingSignalsQuery } from '@/queries/trading-signals';
import type { IncidentDTO, IncidentSeverity } from '@/types/api/risk-events';
import type { TradeExecutionDTO, TradeStatus } from '@/types/api/trade-history';
import type { TradingSignalDTO } from '@/types/api/trading-signals';
import type { MarketCode, OpsSnapshot, SnapshotPosition, TradingMode } from '@/types/api/snapshot';
import { formatCurrency, formatLocalDateTime, formatNumber, toPercentString } from './format';
import { MarketTabs } from './market-tabs';
import { ROUTE_TO_MARKET, type DashboardRouteKey } from './types';

const RECENT_SIGNAL_PAGE_SIZE = 3;
const RECENT_TRADE_PAGE_SIZE = 3;
const RISK_ALERT_LIMIT = 2;
const POSITION_LIMIT = 20;

const MARKET_LABEL: Record<MarketCode, string> = {
  CRYPTO: '코인',
  KR: '국장',
  US: '미장',
};

type AlertLevel = 'INFO' | 'WARN' | 'CRITICAL';

type DashboardAlert = {
  id: string;
  title: string;
  summary: string;
  level: AlertLevel;
  triggeredAtUtc: string;
};

function parseIsoToMillis(iso: string | null): number {
  if (!iso) return 0;
  const parsed = DateTime.fromISO(iso, { setZone: true });
  if (!parsed.isValid) return 0;
  return parsed.toMillis();
}

function sideLabel(side: 'BUY' | 'SELL'): string {
  return side === 'BUY' ? '매수' : '매도';
}

function signalTypeLabel(type: 'BUY' | 'SELL' | 'HOLD'): string {
  if (type === 'BUY') return '매수';
  if (type === 'SELL') return '매도';
  return '관망';
}

function queueStatusLabel(status: TradingSignalDTO['queue_status']): string {
  if (status === 'PENDING') return '대기';
  if (status === 'EXECUTED') return '실행';
  return '거절';
}

function queueStatusTone(status: TradingSignalDTO['queue_status']): string {
  if (status === 'PENDING') return 'bg-slate-100 text-slate-700';
  if (status === 'EXECUTED') return 'bg-emerald-100 text-emerald-700';
  return 'bg-rose-100 text-rose-700';
}

function rejectReasonLabel(reason: TradeExecutionDTO['reject_reason'] | null): string | null {
  if (!reason) return null;
  if (reason === 'INSUFFICIENT_BALANCE') return '주문 가능 잔고 부족';
  if (reason === 'SPOT_SELL_WITHOUT_HOLDINGS') return '보유 수량 부족으로 매도 거절';
  if (reason === 'RISK_LIMIT_EXCEEDED') return '리스크 한도 초과로 차단';
  if (reason === 'CIRCUIT_BREAKER_BLOCKED') return '서킷 브레이커로 차단';
  if (reason === 'DATA_STALE') return '시장 데이터 지연으로 차단';
  if (reason === 'DB_SYNC_DEGRADED') return 'DB 동기화 지연으로 차단';
  return reason;
}

function outcomeReasonLabel(outcome: TradeExecutionDTO['outcome']): string | null {
  if (!outcome) return null;
  if (outcome === 'TP') return '익절 조건 충족';
  if (outcome === 'SL') return '손절 조건 충족';
  if (outcome === 'MANUAL') return '수동 청산';
  if (outcome === 'CIRCUIT_BREAKER') return '서킷 브레이커 청산';
  if (outcome === 'FORCE_RECONCILE') return '포지션 강제 동기화 청산';
  return outcome;
}

function humanizeReasonText(raw: string): string {
  const normalized = raw.trim();
  if (!normalized) return '';

  const upper = normalized.toUpperCase();
  if (upper === 'CIRCUIT_BREAKER' || upper.includes('CIRCUIT_BREAKER')) {
    return '서킷 브레이커로 거래 차단/청산';
  }
  if (upper.includes('INSUFFICIENT_BALANCE') || upper.includes('NOT_ENOUGH_BALANCE')) {
    return '주문 가능 잔고 부족';
  }
  if (upper.includes('MIN_ORDER') || upper.includes('최소주문금액')) {
    return '최소 주문 금액 미달';
  }
  if (upper.includes('DATA_STALE') || upper.includes('STALE')) {
    return '시장 데이터 지연으로 스킵';
  }
  if (upper.includes('RISK_LIMIT') || upper.includes('EXPOSURE')) {
    return '리스크 한도 초과';
  }
  if (upper.includes('DB_SYNC') || upper.includes('SCHEMA_CACHE') || upper.includes('RECONCILE')) {
    return 'DB 동기화 이슈로 스킵';
  }
  return normalized;
}

function circuitReasonLabel(rawReason: string | null): string {
  const reason = String(rawReason ?? '').trim();
  if (!reason) return '원인 미상';

  const upper = reason.toUpperCase();
  if (upper === 'CIRCUIT_BREAKER' || upper.includes('CIRCUIT_BREAKER')) {
    return '일일 손실 한도 초과로 자동 차단';
  }
  if (upper === 'RISK_EVENTS' || upper === 'RISK_EVENT') {
    return '리스크 이벤트 누적으로 자동 차단';
  }
  if (upper.includes('LOSS') || upper.includes('DRAWDOWN')) {
    return '손실 제한 조건 충족으로 자동 차단';
  }
  return reason;
}

function tradeStatusLabel(status: TradeStatus): string {
  if (status === 'SUCCESS') return '성공';
  if (status === 'PENDING') return '대기';
  if (status === 'CANCELED') return '취소';
  return '실패';
}

function tradeStatusTone(status: TradeStatus): string {
  if (status === 'SUCCESS') return 'bg-emerald-100 text-emerald-700';
  if (status === 'PENDING') return 'bg-slate-100 text-slate-700';
  if (status === 'CANCELED') return 'bg-zinc-100 text-zinc-700';
  return 'bg-rose-100 text-rose-700';
}

function tradingModeLabel(mode: TradingMode): string {
  if (mode === 'LIVE') return '실거래';
  if (mode === 'DRY_RUN') return '모의';
  return '중지';
}

function tradingModeTone(mode: TradingMode): string {
  if (mode === 'LIVE') return 'bg-rose-100 text-rose-700';
  if (mode === 'DRY_RUN') return 'bg-blue-100 text-blue-700';
  return 'bg-slate-200 text-slate-700';
}

function metricTone(value: string | null): string {
  if (value === null) return 'text-slate-500';
  try {
    return new Big(value).gte(0) ? 'text-emerald-600' : 'text-rose-600';
  } catch {
    return 'text-slate-500';
  }
}

function rateTone(value: string | null): string {
  if (value === null) return 'text-slate-500';
  try {
    return new Big(value).gte(0) ? 'text-emerald-600' : 'text-rose-600';
  } catch {
    return 'text-slate-500';
  }
}

function incidentTitleLabel(type: IncidentDTO['type']): string {
  if (type === 'CIRCUIT_BREAKER') return '서킷 브레이커';
  if (type === 'DB_SYNC') return 'DB 동기화 저하';
  if (type === 'BROKER_CONNECTIVITY') return '브로커 연결 이상';
  if (type === 'BROKER_ORDER_FAILURES') return '주문 실패 증가';
  if (type === 'DATA_FRESHNESS') return '데이터 지연';
  return '리스크 룰 위반';
}

function incidentLevelFromSeverity(severity: IncidentSeverity): AlertLevel {
  if (severity === 'CRITICAL') return 'CRITICAL';
  if (severity === 'WARN') return 'WARN';
  return 'INFO';
}

function alertTone(level: AlertLevel): string {
  if (level === 'CRITICAL') return 'border-rose-300 bg-rose-50';
  if (level === 'WARN') return 'border-amber-300 bg-amber-50';
  return 'border-slate-200 bg-slate-50';
}

function alertLevelLabel(level: AlertLevel): string {
  if (level === 'CRITICAL') return '차단';
  if (level === 'WARN') return '경고';
  return '정보';
}

function resolveSystemState(
  snapshot: OpsSnapshot,
  alertCount: number,
): {
  label: '정상' | '경고' | '차단';
  tone: string;
} {
  const isBlocked =
    snapshot.systemStatus.systemState === 'ERROR' ||
    snapshot.systemStatus.circuitBreaker.state === 'TRIGGERED';
  if (isBlocked) {
    return { label: '차단', tone: 'bg-rose-100 text-rose-700' };
  }

  const isWarning =
    snapshot.systemStatus.systemState === 'GUARD' ||
    snapshot.systemStatus.circuitBreaker.state === 'ON' ||
    snapshot.systemStatus.snapshotFreshness.level !== 'NORMAL' ||
    alertCount > 0;

  if (isWarning) {
    return { label: '경고', tone: 'bg-amber-100 text-amber-700' };
  }

  return { label: '정상', tone: 'bg-emerald-100 text-emerald-700' };
}

function buildDashboardAlerts(snapshot: OpsSnapshot, incidents: IncidentDTO[]): DashboardAlert[] {
  const alerts: DashboardAlert[] = incidents.map((incident) => ({
    id: `incident:${incident.id}`,
    title: incidentTitleLabel(incident.type),
    summary: incident.summary,
    level: incidentLevelFromSeverity(incident.severity),
    triggeredAtUtc: incident.last_triggered_at,
  }));

  if (snapshot.systemStatus.circuitBreaker.state === 'TRIGGERED') {
    alerts.push({
      id: 'system:circuit-triggered',
      title: '서킷 브레이커 발동',
      summary: circuitReasonLabel(snapshot.systemStatus.circuitBreaker.reason),
      level: 'CRITICAL',
      triggeredAtUtc:
        snapshot.systemStatus.circuitBreaker.triggeredAtUtc ??
        snapshot.systemStatus.snapshotFreshness.checkedAtUtc,
    });
  }

  if (snapshot.systemStatus.systemState === 'GUARD') {
    alerts.push({
      id: 'system:guard-blocked',
      title: '시스템 가드 차단',
      summary: '가드 조건으로 일부 또는 전체 주문 실행이 차단되어 있습니다.',
      level: 'WARN',
      triggeredAtUtc: snapshot.systemStatus.snapshotFreshness.checkedAtUtc,
    });
  }

  if (snapshot.systemStatus.snapshotFreshness.level !== 'NORMAL') {
    alerts.push({
      id: 'system:data-stale',
      title: '데이터 stale 감지',
      summary: `스냅샷 상태: ${snapshot.systemStatus.snapshotFreshness.level}`,
      level: snapshot.systemStatus.snapshotFreshness.level === 'WARNING' ? 'CRITICAL' : 'WARN',
      triggeredAtUtc: snapshot.systemStatus.snapshotFreshness.checkedAtUtc,
    });
  }

  const deduped = new Map<string, DashboardAlert>();
  alerts.forEach((alert) => {
    if (!deduped.has(alert.id)) {
      deduped.set(alert.id, alert);
    }
  });

  const rank: Record<AlertLevel, number> = {
    CRITICAL: 3,
    WARN: 2,
    INFO: 1,
  };

  return Array.from(deduped.values())
    .sort((left, right) => {
      if (rank[left.level] !== rank[right.level]) {
        return rank[right.level] - rank[left.level];
      }
      return parseIsoToMillis(right.triggeredAtUtc) - parseIsoToMillis(left.triggeredAtUtc);
    })
    .slice(0, RISK_ALERT_LIMIT);
}

function mapLatestSignalBySymbol(signals: TradingSignalDTO[]): Map<string, TradingSignalDTO> {
  const out = new Map<string, TradingSignalDTO>();
  signals.forEach((signal) => {
    if (!out.has(signal.symbol)) {
      out.set(signal.symbol, signal);
    }
  });
  return out;
}

function hasValidPrice(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    return new Big(value).gt(0);
  } catch {
    return false;
  }
}

function toExecutedAmount(trade: TradeExecutionDTO): string {
  try {
    const amount = new Big(trade.executed_qty).times(trade.executed_price).toFixed(2);
    return formatCurrency(amount);
  } catch {
    return '정보 없음';
  }
}

function recentTradeReason(trade: TradeExecutionDTO): string {
  const directReason =
    trade.decision_reason ?? trade.risk_decision_summary ?? trade.error_summary ?? null;
  if (directReason) return humanizeReasonText(directReason);

  const outcome = outcomeReasonLabel(trade.outcome);
  if (outcome) return outcome;

  const reject = rejectReasonLabel(trade.reject_reason);
  if (reject) return reject;

  if (trade.trade_status === 'SUCCESS') {
    return trade.side === 'BUY' ? '매수 신호 체결' : '매도 신호 체결';
  }
  if (trade.trade_status === 'REJECTED_RISK') return '리스크 룰로 주문 거절';
  if (trade.trade_status === 'FAILED_BROKER') return '브로커 주문 실패';
  if (trade.trade_status === 'SYNC_FAILED_DB') return '주문 후 DB 동기화 실패';
  if (trade.trade_status === 'SKIPPED') return '전략 조건으로 주문 스킵';
  if (trade.trade_status === 'CANCELED') return '주문 취소';
  if (trade.trade_status === 'PENDING') return '주문 대기';
  return '사유 데이터 없음';
}

function signalReason(signal: TradingSignalDTO): string {
  const direct =
    signal.reason ??
    signal.decision_summary ??
    signal.risk_decision ??
    rejectReasonLabel(signal.reject_reason);
  if (direct) return humanizeReasonText(direct);

  if (signal.queue_status === 'EXECUTED') {
    return signal.signal_type === 'BUY' ? '매수 신호 실행' : '매도 신호 실행';
  }
  if (signal.queue_status === 'REJECTED') return '리스크/주문 조건으로 거절';
  return '신호 대기 중';
}

export function DashboardShell({ routeKey }: { routeKey: DashboardRouteKey }) {
  const [compactMode, setCompactMode] = React.useState(true);
  const [cryptoSignalPage, setCryptoSignalPage] = React.useState(1);
  const [recentTradePage, setRecentTradePage] = React.useState(1);

  const selectedMarket = ROUTE_TO_MARKET[routeKey];
  const snapshotQuery = useSnapshotQuery({ refetchInterval: 30_000 });
  const riskQuery = useRiskEventsQuery({
    market: selectedMarket,
    hours: 24,
    refetchInterval: 30_000,
  });
  const tradeHistoryQuery = useTradeHistoryQuery({
    market: selectedMarket,
    status: selectedMarket === 'CRYPTO' ? 'SUCCESS' : undefined,
    page: 1,
    pageSize: 30,
    refetchInterval: 30_000,
  });
  const signalsQuery = useTradingSignalsQuery({
    market: selectedMarket,
    minConfidence: 0,
    refetchInterval: 30_000,
  });

  const signals = (signalsQuery.data?.signals ?? []).filter(
    (signal) => signal.market === selectedMarket,
  );
  const tradeRows = (tradeHistoryQuery.data?.trades ?? []).filter(
    (trade) => trade.trade_status !== 'SKIPPED',
  );

  React.useEffect(() => {
    setCryptoSignalPage(1);
    setRecentTradePage(1);
  }, [selectedMarket]);

  const recentSignalsForCrypto = React.useMemo(
    () =>
      signals
        .filter((signal) => signal.market === 'CRYPTO')
        .sort(
          (left, right) => parseIsoToMillis(right.created_at) - parseIsoToMillis(left.created_at),
        ),
    [signals],
  );
  const cryptoSignalPageCount = Math.max(
    1,
    Math.ceil(recentSignalsForCrypto.length / RECENT_SIGNAL_PAGE_SIZE),
  );
  const safeCryptoSignalPage = Math.min(cryptoSignalPage, cryptoSignalPageCount);
  const pagedCryptoSignals = React.useMemo(
    () =>
      recentSignalsForCrypto.slice(
        (safeCryptoSignalPage - 1) * RECENT_SIGNAL_PAGE_SIZE,
        safeCryptoSignalPage * RECENT_SIGNAL_PAGE_SIZE,
      ),
    [recentSignalsForCrypto, safeCryptoSignalPage],
  );

  const recentTradePageCount = Math.max(1, Math.ceil(tradeRows.length / RECENT_TRADE_PAGE_SIZE));
  const safeRecentTradePage = Math.min(recentTradePage, recentTradePageCount);
  const pagedRecentTrades = React.useMemo(
    () =>
      tradeRows.slice(
        (safeRecentTradePage - 1) * RECENT_TRADE_PAGE_SIZE,
        safeRecentTradePage * RECENT_TRADE_PAGE_SIZE,
      ),
    [tradeRows, safeRecentTradePage],
  );

  if (snapshotQuery.isLoading) {
    return (
      <Card className="border-slate-300/80 bg-white/90">
        <CardContent className="p-8 text-center text-sm text-slate-600">
          운영 스냅샷을 불러오는 중입니다...
        </CardContent>
      </Card>
    );
  }

  if (snapshotQuery.isError || !snapshotQuery.data) {
    return (
      <Card className="border-rose-300 bg-rose-50">
        <CardContent className="p-8 text-center text-sm text-rose-700">
          스냅샷 데이터를 불러오지 못했습니다.
        </CardContent>
      </Card>
    );
  }

  const snapshot = snapshotQuery.data;
  const daily = snapshot.performance.DAILY;
  const marketSummary = snapshot.byMarket[selectedMarket];
  const positions = snapshot.positions
    .filter((position) => position.market === selectedMarket)
    .slice(0, POSITION_LIMIT);
  const latestSignalBySymbol = mapLatestSignalBySymbol(signals);
  const riskIncidents = (riskQuery.data?.incidents ?? []).filter(
    (incident) => incident.market === selectedMarket || incident.market === 'ALL',
  );
  const alerts = buildDashboardAlerts(snapshot, riskIncidents);
  const systemState = resolveSystemState(snapshot, alerts.length);
  const isLive = snapshot.systemStatus.tradingMode === 'LIVE';
  const lastSyncedAt =
    snapshot.systemStatus.timeline.lastDataCollectedAtUtc ??
    snapshot.systemStatus.timeline.lastOrderExecutedAtUtc ??
    snapshot.updatedAt;

  return (
    <div className="space-y-4">
      <Card
        className={`border shadow-sm ${
          isLive
            ? 'border-rose-300 bg-linear-to-r from-rose-50 via-orange-50 to-amber-50'
            : 'border-slate-300 bg-linear-to-r from-slate-100 via-slate-50 to-blue-50'
        }`}
      >
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[11px] tracking-[0.2em] text-slate-500 uppercase">운영 상태</p>
              <h2 className="text-lg font-semibold text-slate-900 md:text-xl">모니터링 대시보드</h2>
            </div>
            <Badge variant="secondary" className="bg-white text-slate-700">
              <RefreshCw className="mr-1 size-3" />
              30초 자동 갱신
            </Badge>
          </div>

          {snapshot.systemStatus.circuitBreaker.state === 'TRIGGERED' && (
            <div className="rounded-xl border border-rose-300 bg-rose-100 px-3 py-2 text-sm font-medium text-rose-800">
              서킷 브레이커 발동: {circuitReasonLabel(snapshot.systemStatus.circuitBreaker.reason)}
            </div>
          )}

          <Separator className="bg-slate-300" />

          <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
            <StatusCard
              label="총 자산"
              value={formatCurrency(snapshot.total.asset)}
              tone="bg-slate-900 text-white"
            />
            <StatusCard
              label="오늘 손익"
              value={`${formatCurrency(daily.pnlAmount)} (${toPercentString(daily.pnlRatePct)})`}
              tone={
                metricTone(daily.pnlAmount) === 'text-emerald-600'
                  ? 'bg-emerald-100 text-emerald-700'
                  : 'bg-rose-100 text-rose-700'
              }
            />
            <StatusCard
              label="거래 모드"
              value={tradingModeLabel(snapshot.systemStatus.tradingMode)}
              tone={tradingModeTone(snapshot.systemStatus.tradingMode)}
            />
            <StatusCard label="시스템 상태" value={systemState.label} tone={systemState.tone} />
            <StatusCard
              label="마지막 동기화"
              value={formatLocalDateTime(lastSyncedAt)}
              tone="bg-slate-100 text-slate-700"
            />
          </div>
        </CardContent>
      </Card>

      <MarketTabs active={routeKey} />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <Card className="border-slate-300 bg-white">
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-base">보유 종목</CardTitle>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() => setCompactMode((prev) => !prev)}
                >
                  {compactMode ? '카드 확장' : '카드 압축'}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-2 p-4">
              {positions.length === 0 ? (
                <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-4 text-sm text-slate-600">
                  현재 {MARKET_LABEL[selectedMarket]} 보유 종목이 없습니다.
                </p>
              ) : (
                positions.map((position: SnapshotPosition) => {
                  const protection = latestSignalBySymbol.get(position.symbol);
                  return (
                    <article
                      key={position.id}
                      className="rounded-xl border border-slate-200 bg-white p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">{position.symbol}</h3>
                        <span className={`text-sm font-semibold ${rateTone(position.pnlRatePct)}`}>
                          {toPercentString(position.pnlRatePct)}
                        </span>
                      </div>

                      <div
                        className={`grid gap-1 text-xs text-slate-600 ${
                          compactMode ? 'grid-cols-2' : 'grid-cols-2 md:grid-cols-4'
                        }`}
                      >
                        <p>수량: {formatNumber(position.qty, 4)}</p>
                        <p>평균가: {formatCurrency(position.avgPrice)}</p>
                        <p>현재가: {formatCurrency(position.currentPrice)}</p>
                        <p className={metricTone(position.pnl)}>
                          손익: {formatCurrency(position.pnl)}
                        </p>
                        {hasValidPrice(protection?.target_price) && (
                          <p>익절가: {formatCurrency(protection?.target_price ?? null)}</p>
                        )}
                        {hasValidPrice(protection?.stop_loss) && (
                          <p>손절가: {formatCurrency(protection?.stop_loss ?? null)}</p>
                        )}
                      </div>
                    </article>
                  );
                })
              )}
            </CardContent>
          </Card>

          {selectedMarket === 'CRYPTO' && (
            <Card className="border-slate-300 bg-white">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">코인 AI 매매신호</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 p-4">
                {recentSignalsForCrypto.length === 0 ? (
                  <p className="text-sm text-slate-500">표시할 신호가 없습니다.</p>
                ) : (
                  pagedCryptoSignals.map((signal) => (
                    <article
                      key={signal.id}
                      className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <p className="font-semibold text-slate-900">{signal.symbol}</p>
                        <Badge variant="secondary" className={queueStatusTone(signal.queue_status)}>
                          {queueStatusLabel(signal.queue_status)}
                        </Badge>
                      </div>
                      <p className="pt-1 text-slate-700">
                        신호: {signalTypeLabel(signal.signal_type)}
                      </p>
                      <p className="text-slate-700">
                        생성 시각: {formatLocalDateTime(signal.created_at)}
                      </p>
                      {hasValidPrice(signal.target_price) && (
                        <p className="text-slate-700">
                          익절가: {formatCurrency(signal.target_price)}
                        </p>
                      )}
                      {hasValidPrice(signal.stop_loss) && (
                        <p className="text-slate-700">손절가: {formatCurrency(signal.stop_loss)}</p>
                      )}
                      <p className="text-slate-600">사유: {signalReason(signal)}</p>
                    </article>
                  ))
                )}
                {recentSignalsForCrypto.length > 0 && (
                  <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                    <span>
                      페이지 {safeCryptoSignalPage} / {cryptoSignalPageCount} (총{' '}
                      {recentSignalsForCrypto.length}건)
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => setCryptoSignalPage(Math.max(1, safeCryptoSignalPage - 1))}
                        disabled={safeCryptoSignalPage <= 1}
                      >
                        이전
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          setCryptoSignalPage(
                            Math.min(cryptoSignalPageCount, safeCryptoSignalPage + 1),
                          )
                        }
                        disabled={safeCryptoSignalPage >= cryptoSignalPageCount}
                      >
                        다음
                      </Button>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          <Card className="border-slate-300 bg-white">
            <CardHeader className="pb-2">
              <CardTitle className="text-base">최근 체결</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 p-4">
              {tradeRows.length === 0 ? (
                <p className="text-sm text-slate-500">최근 체결 내역이 없습니다.</p>
              ) : (
                pagedRecentTrades.map((trade: TradeExecutionDTO) => {
                  const reason = recentTradeReason(trade);
                  return (
                    <article
                      key={trade.id}
                      className="rounded-xl border border-slate-200 p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-semibold text-slate-900">{trade.symbol}</p>
                        <Badge variant="secondary" className={tradeStatusTone(trade.trade_status)}>
                          {tradeStatusLabel(trade.trade_status)}
                        </Badge>
                      </div>
                      <div className="grid grid-cols-2 gap-1 pt-1 text-slate-700 md:grid-cols-3">
                        <p>시간: {formatLocalDateTime(trade.created_at)}</p>
                        <p>구분: {sideLabel(trade.side)}</p>
                        <p>수량: {formatNumber(trade.executed_qty, 4)}</p>
                        <p>체결 금액: {toExecutedAmount(trade)}</p>
                        <p className="md:col-span-2">매수/매도 사유: {reason}</p>
                      </div>

                      {trade.trade_status !== 'SUCCESS' && reason !== '사유 데이터 없음' && (
                        <details className="mt-2 rounded-lg border border-slate-200 bg-slate-50 p-2">
                          <summary className="cursor-pointer text-slate-700">
                            실패 사유 자세히 보기
                          </summary>
                          <p className="pt-1 text-slate-600">{reason}</p>
                        </details>
                      )}
                    </article>
                  );
                })
              )}
              {tradeRows.length > 0 && (
                <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                  <span>
                    페이지 {safeRecentTradePage} / {recentTradePageCount} (총 {tradeRows.length}건)
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setRecentTradePage(Math.max(1, safeRecentTradePage - 1))}
                      disabled={safeRecentTradePage <= 1}
                    >
                      이전
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setRecentTradePage(Math.min(recentTradePageCount, safeRecentTradePage + 1))
                      }
                      disabled={safeRecentTradePage >= recentTradePageCount}
                    >
                      다음
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        <div className="space-y-4">
          <Card className="border-slate-300 bg-white">
            <CardHeader className="pb-2">
              <CardTitle className="text-base">시스템 요약</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 p-4 text-sm text-slate-700">
              <p className="flex items-center justify-between">
                <span>선택 시장</span>
                <strong>{MARKET_LABEL[selectedMarket]}</strong>
              </p>
              <p className="flex items-center justify-between">
                <span>시장 자산</span>
                <strong>{formatCurrency(marketSummary.asset)}</strong>
              </p>
              <p className="flex items-center justify-between">
                <span>시장 현금</span>
                <strong>{formatCurrency(marketSummary.cash)}</strong>
              </p>
              <p className="flex items-center justify-between">
                <span>보유 종목 수</span>
                <strong>{marketSummary.positionCount}개</strong>
              </p>
              <p className="flex items-center justify-between">
                <span>데이터 상태</span>
                <strong>{snapshot.systemStatus.snapshotFreshness.level}</strong>
              </p>
              <p className="flex items-center justify-between">
                <span>최근 주문 실행</span>
                <strong>
                  {formatLocalDateTime(snapshot.systemStatus.timeline.lastOrderExecutedAtUtc)}
                </strong>
              </p>
            </CardContent>
          </Card>

          {alerts.length > 0 && (
            <Card className="border-slate-300 bg-white">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">리스크 경고</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 p-4">
                {alerts.map((alert) => (
                  <article
                    key={alert.id}
                    className={`rounded-xl border p-3 ${alertTone(alert.level)}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-semibold text-slate-900">{alert.title}</p>
                      <Badge variant="secondary" className="bg-white text-slate-700">
                        {alertLevelLabel(alert.level)}
                      </Badge>
                    </div>
                    <p className="pt-1 text-xs text-slate-700">{alert.summary}</p>
                    <p className="pt-1 text-[11px] text-slate-600">
                      최근 시각: {formatLocalDateTime(alert.triggeredAtUtc)}
                    </p>
                  </article>
                ))}
              </CardContent>
            </Card>
          )}

          <Card className="border-slate-300 bg-white">
            <CardContent className="flex items-center gap-2 p-4 text-xs text-slate-600">
              <Clock3 className="size-3.5" />
              마지막 체크:{' '}
              {formatLocalDateTime(snapshot.systemStatus.snapshotFreshness.checkedAtUtc)}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

function StatusCard({ label, value, tone }: { label: string; value: string; tone: string }) {
  return (
    <div className="rounded-xl border border-white/80 bg-white/80 p-2">
      <p className="text-[11px] text-slate-500">{label}</p>
      <Badge variant="secondary" className={`mt-1 ${tone}`}>
        {value}
      </Badge>
    </div>
  );
}
