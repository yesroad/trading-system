import Big from 'big.js';
import { DateTime } from 'luxon';
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { normalizeUtcIso, toIsoString, type Nullable } from '@workspace/shared-utils';
import { envBooleanServer, envServer } from '@/lib/env.server';
import { requireApiUser } from '@/lib/auth/require-api-user';
import type {
  BrokerConnectivity,
  DataFreshnessStatus,
  MarketHealth,
  MarketCode,
  MarketPortfolioSummary,
  OpsSnapshot,
  PerformanceMetrics,
  SkipReasonCode,
  SystemStatus,
  TradingMode,
  SnapshotPerformance,
  SnapshotPosition,
} from '@/types/api/snapshot';

export const runtime = 'nodejs';

type DbPositionRow = {
  broker: string | null;
  market: string | null;
  symbol: string | null;
  qty: number | string | null;
  avg_price: number | string | null;
  updated_at: string | null;
};

type DbTradeExecutionRow = {
  broker: string | null;
  market: string | null;
  symbol: string | null;
  side: string | null;
  status: string | null;
  qty: number | string | null;
  price: number | string | null;
  metadata: unknown;
  created_at: string | null;
  executed_at: string | null;
};

type DbDailyStatsRow = {
  date: string | null;
  total_trades: number | string | null;
  successful_trades: number | string | null;
  failed_trades: number | string | null;
  total_buy_amount: number | string | null;
  total_sell_amount: number | string | null;
};

type DbKisPriceRow = {
  symbol: string | null;
  price: number | string | null;
  ts: string | null;
};

type DbUpbitPriceRow = {
  market: string | null;
  close: number | string | null;
  candle_time_utc: string | null;
};

type DbUsPriceRow = {
  symbol: string | null;
  close: number | string | null;
  ts: string | null;
};

type DbWorkerStatusRow = {
  service: string | null;
  state: string | null;
  run_mode: string | null;
  last_event_at: string | null;
};

type DbAccountCashRow = {
  market: string | null;
  cash_available: number | string | null;
  as_of: string | null;
  created_at: string | null;
};

type DbRiskEventRow = {
  event_type: string | null;
  violation_type: string | null;
  severity: string | null;
  created_at: string | null;
  violation_details: unknown;
};

type DbSystemGuardRow = {
  id: number | null;
  trading_enabled: boolean | null;
  reason: string | null;
  cooldown_until: string | null;
  circuit_breaker_cooldown_until: string | null;
  updated_at: string | null;
};

type DbTimestampRow = {
  created_at: string | null;
};

type DbRuntimeMetricRow = {
  memory_mb: number | string | null;
  measured_at: string | null;
};

type DbNotificationEventRow = {
  event_type: string | null;
  message: string | null;
  created_at: string | null;
};

type DbDashboardApiCacheRow = {
  cache_key: string | null;
  payload: unknown;
  updated_at: string | null;
};

type SnapshotLkgPayload = {
  timeline?: {
    lastDataCollectedAtUtc?: string | null;
    lastSignalGeneratedAtUtc?: string | null;
    lastOrderExecutedAtUtc?: string | null;
  };
  memoryUsageMb?: number | null;
  marketLastEventAtUtcByMarket?: Partial<Record<MarketCode, string>>;
  brokerLastSuccessAtUtcByBroker?: Partial<Record<'UPBIT' | 'KIS' | 'YF', string>>;
};

type UntypedSupabaseClient = {
  from: (table: string) => {
    select: (...args: unknown[]) => {
      eq: (...args: unknown[]) => {
        maybeSingle: () => Promise<{
          data: unknown;
          error: { code?: string; message: string } | null;
        }>;
      };
    };
    upsert: (
      values: Record<string, unknown>,
      options?: { onConflict?: string },
    ) => Promise<{ error: { code?: string; message: string } | null }>;
  };
};

type PriceEntry = {
  price: Big;
  updatedAtUtc: string;
};

type PnlState = {
  qty: Big;
  cost: Big;
  realized: Big;
};

type CacheEntry = {
  expiresAtMs: number;
  body: OpsSnapshot;
};

const CACHE_TTL_MS = 8_000;
const HEALTH_STALE_MINUTES = 30;
const MARKET_CODES: MarketCode[] = ['CRYPTO', 'KR', 'US'];
const MARKET_SERVICE_MAP: Record<MarketCode, string> = {
  CRYPTO: 'upbit-collector',
  KR: 'kis-collector',
  US: 'yf-collector',
};
const MARKET_ENABLED_BY_ENV: Record<MarketCode, boolean> = {
  KR: envBooleanServer('ENABLE_KR', true),
  US: envBooleanServer('ENABLE_US', true),
  CRYPTO: envBooleanServer('ENABLE_CRYPTO', true),
};
const SNAPSHOT_LKG_CACHE_KEY = 'ops_snapshot_lkg_v1';

let cacheEntry: CacheEntry | null = null;
let supabase: ReturnType<typeof createClient> | null = null;

function getSupabaseClient() {
  if (!supabase) {
    supabase = createClient(envServer('SUPABASE_URL'), envServer('SUPABASE_KEY'), {
      auth: { persistSession: false },
    });
  }
  return supabase;
}

function asBigOrZero(value: number | string | null | undefined): Big {
  if (value === null || value === undefined) return new Big(0);
  try {
    return new Big(value);
  } catch (error: unknown) {
    void error;
    return new Big(0);
  }
}

function nowUtcIso(): string {
  return toIsoString(DateTime.utc());
}

function toUtcMillis(iso: Nullable<string>): Nullable<number> {
  if (!iso) return null;
  const parsed = DateTime.fromISO(normalizeUtcIso(iso), { zone: 'utc' });
  if (!parsed.isValid) return null;
  return parsed.toMillis();
}

function normalizeMarket(raw: string | null | undefined): MarketCode | null {
  const key = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (key === 'CRYPTO' || key === 'COIN') return 'CRYPTO';
  if (key === 'KR' || key === 'KRX' || key === 'KOREA') return 'KR';
  if (key === 'US' || key === 'USA' || key === 'NYSE' || key === 'NASDAQ') return 'US';
  return null;
}

function normalizeSymbol(raw: string | null | undefined): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase();
}

function normalizeKrSymbol(raw: string): string {
  const symbol = normalizeSymbol(raw);
  return symbol.startsWith('KRX:') ? symbol : `KRX:${symbol}`;
}

function normalizeCryptoSymbol(raw: string): string {
  const symbol = normalizeSymbol(raw);
  if (symbol.startsWith('KRW-')) return symbol.slice(4);
  return symbol;
}

function parseMarketFromExecution(row: DbTradeExecutionRow): MarketCode | null {
  const metadata =
    row.metadata && typeof row.metadata === 'object'
      ? (row.metadata as Record<string, unknown>)
      : null;
  const directFromColumn = normalizeMarket(row.market);
  if (directFromColumn) return directFromColumn;

  const metadataMarket = typeof metadata?.market === 'string' ? metadata.market : null;
  const direct = normalizeMarket(metadataMarket);
  if (direct) return direct;

  const symbol = normalizeSymbol(row.symbol);
  if (symbol.startsWith('KRW-')) return 'CRYPTO';
  if (symbol.startsWith('KRX:') || /^\d{6}$/.test(symbol)) return 'KR';
  if (symbol.length > 0) return 'US';

  return null;
}

function isFilledExecution(row: DbTradeExecutionRow): boolean {
  const metadata =
    row.metadata && typeof row.metadata === 'object'
      ? (row.metadata as Record<string, unknown>)
      : null;
  if (metadata?.dryRun === true) return false;

  const status = normalizeSymbol(row.status);
  if (!status) return false;

  return (
    status === 'FILLED' ||
    status === 'DONE' ||
    status === 'EXECUTED' ||
    status === 'SUCCESS' ||
    status === 'COMPLETED'
  );
}

function parseExecutionSide(raw: string | null | undefined): 'BUY' | 'SELL' | null {
  const side = normalizeSymbol(raw);
  if (side === 'BUY' || side === 'B') return 'BUY';
  if (side === 'SELL' || side === 'S') return 'SELL';
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function includesKeyword(raw: string, keywords: string[]): boolean {
  return keywords.some((keyword) => raw.includes(keyword));
}

function inferTradingMode(
  workerRows: DbWorkerStatusRow[],
  executionRows: DbTradeExecutionRow[],
): TradingMode {
  const tradeExecutor = workerRows.find((row) =>
    String(row.service ?? '')
      .trim()
      .toLowerCase()
      .includes('trade-executor'),
  );

  const executorState = normalizeSymbol(tradeExecutor?.state);
  const executorRunMode = normalizeSymbol(tradeExecutor?.run_mode);

  if (['STOP', 'STOPPED', 'DISABLED', 'OFFLINE', 'PAUSED'].includes(executorState)) {
    return 'PAUSED';
  }
  if (executorRunMode.includes('DRY') || executorRunMode.includes('PAPER')) {
    return 'DRY_RUN';
  }

  const hasRecentDryRunTrade = executionRows.some((row) => {
    const metadata = asRecord(row.metadata);
    if (!metadata) return false;
    if (metadata.dryRun !== true) return false;
    if (!row.created_at) return false;

    const created = DateTime.fromISO(normalizeUtcIso(row.created_at), { zone: 'utc' });
    if (!created.isValid) return false;
    return DateTime.utc().diff(created, 'hours').hours <= 24;
  });

  if (hasRecentDryRunTrade) return 'DRY_RUN';

  if (isHealthyWorkerState(executorState)) return 'LIVE';

  return 'PAUSED';
}

function emptyPerformance(): SnapshotPerformance {
  const base: PerformanceMetrics = {
    totalTrades: 0,
    winTrades: 0,
    lossTrades: 0,
    pnlAmount: null,
    pnlRatePct: null,
  };

  return {
    DAILY: { ...base },
    WEEKLY: { ...base },
    MONTHLY: { ...base },
    ALL: { ...base },
  };
}

function computePerformance(rows: DbDailyStatsRow[]): SnapshotPerformance {
  const periods = emptyPerformance();
  const now = DateTime.utc();

  const periodFilter = {
    DAILY: (d: DateTime) => d >= now.minus({ days: 1 }),
    WEEKLY: (d: DateTime) => d >= now.minus({ days: 7 }),
    MONTHLY: (d: DateTime) => d >= now.minus({ months: 1 }),
    ALL: (_d: DateTime) => true,
  } as const;

  (Object.keys(periodFilter) as Array<keyof typeof periodFilter>).forEach((period) => {
    let totalTrades = 0;
    let winTrades = 0;
    let lossTrades = 0;
    let buyAmount = new Big(0);
    let sellAmount = new Big(0);

    rows.forEach((row) => {
      const date = row.date ? DateTime.fromISO(row.date, { zone: 'utc' }) : null;
      if (!date || !date.isValid) return;
      if (!periodFilter[period](date)) return;

      totalTrades += Number(asBigOrZero(row.total_trades).toString());
      winTrades += Number(asBigOrZero(row.successful_trades).toString());
      lossTrades += Number(asBigOrZero(row.failed_trades).toString());
      buyAmount = buyAmount.plus(asBigOrZero(row.total_buy_amount));
      sellAmount = sellAmount.plus(asBigOrZero(row.total_sell_amount));
    });

    const pnlAmount = sellAmount.minus(buyAmount);
    const pnlRatePct = buyAmount.gt(0) ? pnlAmount.div(buyAmount).times(100) : null;

    periods[period] = {
      totalTrades,
      winTrades,
      lossTrades,
      pnlAmount: pnlAmount.toFixed(2),
      pnlRatePct: pnlRatePct ? pnlRatePct.toFixed(2) : null,
    };
  });

  return periods;
}

function withChunk<T>(items: T[], size = 100): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function fetchLatestKisPrices(client: ReturnType<typeof createClient>, symbols: string[]) {
  const table = new Map<string, PriceEntry>();
  const normalized = Array.from(new Set(symbols.map((symbol) => normalizeKrSymbol(symbol))));

  for (const chunk of withChunk(normalized)) {
    const res = await client
      .from('kis_price_ticks')
      .select('symbol,price,ts')
      .in('symbol', chunk)
      .limit(5000);
    if (res.error) throw new Error(`kis_price_ticks 조회 실패: ${res.error.message}`);

    ((res.data ?? []) as DbKisPriceRow[]).forEach((row) => {
      const symbol = normalizeSymbol(row.symbol);
      const ts = String(row.ts ?? '');
      if (!symbol || !ts) return;

      const price = asBigOrZero(row.price);
      if (price.lte(0)) return;

      const prev = table.get(symbol);
      const prevMs = toUtcMillis(prev?.updatedAtUtc ?? null) ?? -1;
      const curMs = toUtcMillis(ts) ?? -1;
      if (curMs < prevMs) return;

      table.set(symbol, { price, updatedAtUtc: ts });
    });
  }

  return table;
}

async function fetchLatestUpbitPrices(client: ReturnType<typeof createClient>, symbols: string[]) {
  const table = new Map<string, PriceEntry>();
  const markets = Array.from(
    new Set(
      symbols.map((symbol) => {
        const normalized = normalizeSymbol(symbol);
        return normalized.startsWith('KRW-')
          ? normalized
          : `KRW-${normalizeCryptoSymbol(normalized)}`;
      }),
    ),
  );

  for (const chunk of withChunk(markets)) {
    const res = await client
      .from('upbit_candles')
      .select('market,close,candle_time_utc')
      .in('market', chunk)
      .limit(5000);
    if (res.error) throw new Error(`upbit_candles 조회 실패: ${res.error.message}`);

    ((res.data ?? []) as DbUpbitPriceRow[]).forEach((row) => {
      const market = normalizeSymbol(row.market);
      const ts = String(row.candle_time_utc ?? '');
      if (!market || !ts) return;

      const price = asBigOrZero(row.close);
      if (price.lte(0)) return;

      const prev = table.get(market);
      const prevMs = toUtcMillis(prev?.updatedAtUtc ?? null) ?? -1;
      const curMs = toUtcMillis(ts) ?? -1;
      if (curMs < prevMs) return;

      table.set(market, { price, updatedAtUtc: ts });
      table.set(normalizeCryptoSymbol(market), { price, updatedAtUtc: ts });
    });
  }

  return table;
}

async function fetchLatestUsPrices(client: ReturnType<typeof createClient>, symbols: string[]) {
  const table = new Map<string, PriceEntry>();
  const normalized = Array.from(
    new Set(symbols.map((symbol) => normalizeSymbol(symbol)).filter(Boolean)),
  );

  for (const chunk of withChunk(normalized)) {
    const res = await client
      .from('equity_bars')
      .select('symbol,close,ts')
      .in('symbol', chunk)
      .limit(5000);
    if (res.error) throw new Error(`equity_bars 조회 실패: ${res.error.message}`);

    ((res.data ?? []) as DbUsPriceRow[]).forEach((row) => {
      const symbol = normalizeSymbol(row.symbol);
      const ts = String(row.ts ?? '');
      if (!symbol || !ts) return;

      const price = asBigOrZero(row.close);
      if (price.lte(0)) return;

      const prev = table.get(symbol);
      const prevMs = toUtcMillis(prev?.updatedAtUtc ?? null) ?? -1;
      const curMs = toUtcMillis(ts) ?? -1;
      if (curMs < prevMs) return;

      table.set(symbol, { price, updatedAtUtc: ts });
    });
  }

  return table;
}

function buildPositionKey(broker: string, market: MarketCode, symbol: string): string {
  return `${broker}|${market}|${symbol}`;
}

function formatMoney(value: Big): string {
  return value.toFixed(2);
}

function isHealthyWorkerState(raw: string | null | undefined): boolean {
  const state = normalizeSymbol(raw);
  return state === 'RUNNING' || state === 'SUCCESS' || state === 'SKIPPED';
}

function normalizeRunMode(
  raw: string | null | undefined,
): 'MARKET' | 'PREMARKET' | 'AFTERMARKET' | 'EXTENDED' | 'NO_CHECK' {
  const mode = normalizeSymbol(raw);
  if (mode === 'NO_CHECK' || mode === 'ALWAYS') return 'NO_CHECK';
  if (mode === 'EXTENDED') return 'EXTENDED';
  if (mode === 'PREMARKET') return 'PREMARKET';
  if (mode === 'AFTERMARKET') return 'AFTERMARKET';
  if (mode === 'MARKET' || mode === 'MARKET_ONLY') return 'MARKET';
  return 'MARKET';
}

function isOutsideTradingWindow(nowUtc: DateTime, market: MarketCode, runMode: string): boolean {
  const mode = normalizeRunMode(runMode);
  if (mode === 'NO_CHECK') return false;
  if (market === 'CRYPTO') return false;

  if (market === 'KR') {
    const nowKst = nowUtc.setZone('Asia/Seoul');
    if (nowKst.weekday >= 6) return true;
    const minute = nowKst.hour * 60 + nowKst.minute;
    if (mode === 'PREMARKET') return minute < 8 * 60 || minute > 9 * 60;
    if (mode === 'AFTERMARKET') return minute < 15 * 60 + 30 || minute > 16 * 60;
    if (mode === 'EXTENDED') return minute < 8 * 60 || minute > 16 * 60;
    return minute < 9 * 60 || minute > 15 * 60 + 30;
  }

  const nowNy = nowUtc.setZone('America/New_York');
  if (nowNy.weekday >= 6) return true;
  const minute = nowNy.hour * 60 + nowNy.minute;
  if (mode === 'PREMARKET') return minute < 4 * 60 || minute > 9 * 60 + 30;
  if (mode === 'AFTERMARKET') return minute < 16 * 60 || minute > 20 * 60;
  if (mode === 'EXTENDED') return minute < 4 * 60 || minute > 20 * 60;
  return minute < 9 * 60 + 30 || minute > 16 * 60;
}

function getSessionStatus(nowUtc: DateTime, market: MarketCode): 'MARKET' | 'SKIPPED' {
  if (market === 'CRYPTO') return 'MARKET';

  if (market === 'KR') {
    const now = nowUtc.setZone('Asia/Seoul');
    if (now.weekday >= 6) return 'SKIPPED';
    const m = now.hour * 60 + now.minute;
    if (m >= 9 * 60 && m <= 15 * 60 + 30) return 'MARKET';
    return 'SKIPPED';
  }

  const now = nowUtc.setZone('America/New_York');
  if (now.weekday >= 6) return 'SKIPPED';
  const m = now.hour * 60 + now.minute;
  if (m >= 9 * 60 + 30 && m <= 16 * 60) return 'MARKET';
  return 'SKIPPED';
}

function toCashTimestamp(row: DbAccountCashRow): number {
  const source = row.as_of ?? row.created_at;
  if (!source) return -1;
  return toUtcMillis(source) ?? -1;
}

async function fetchLatestAccountCashByMarket(
  client: ReturnType<typeof createClient>,
): Promise<Partial<Record<MarketCode, Big>>> {
  let rows: DbAccountCashRow[] = [];

  const primary = await client
    .from('account_cash')
    .select('market,cash_available,as_of,created_at')
    .order('as_of', { ascending: false })
    .limit(500);

  if (primary.error) {
    const code = (primary.error as { code?: string }).code;

    // 테이블이 없거나 컬럼이 달라도 API 전체 장애를 내지 않고 기존 추정치로 폴백.
    if (code === '42P01' || code === '42703') {
      return {};
    }
    return {};
  }

  rows = (primary.data ?? []) as DbAccountCashRow[];

  const latest = new Map<MarketCode, { cash: Big; ts: number }>();
  rows.forEach((row) => {
    const market = normalizeMarket(row.market);
    if (!market) return;
    const ts = toCashTimestamp(row);
    const cash = asBigOrZero(row.cash_available);
    if (cash.lt(0)) return;

    const prev = latest.get(market);
    if (prev && prev.ts > ts) return;
    latest.set(market, { cash, ts });
  });

  const out: Partial<Record<MarketCode, Big>> = {};
  latest.forEach((v, k) => {
    out[k] = v.cash;
  });
  return out;
}

async function fetchWorkerRows(
  client: ReturnType<typeof createClient>,
): Promise<DbWorkerStatusRow[]> {
  const withRunMode = await client
    .from('worker_status')
    .select('service,state,run_mode,last_event_at')
    .limit(200);

  if (!withRunMode.error) {
    return (withRunMode.data ?? []) as DbWorkerStatusRow[];
  }

  const code = (withRunMode.error as { code?: string }).code;
  if (code !== '42703') {
    throw new Error(`worker_status 조회 실패: ${withRunMode.error.message}`);
  }

  const withoutRunMode = await client
    .from('worker_status')
    .select('service,state,last_event_at')
    .limit(200);
  if (withoutRunMode.error) {
    throw new Error(`worker_status 조회 실패: ${withoutRunMode.error.message}`);
  }

  return (
    (withoutRunMode.data ?? []) as Array<{
      service: string | null;
      state: string | null;
      last_event_at: string | null;
    }>
  ).map((row) => ({
    ...row,
    run_mode: null,
  }));
}

async function fetchRecentRiskRows(
  client: ReturnType<typeof createClient>,
): Promise<DbRiskEventRow[]> {
  const res = await client
    .from('risk_events')
    .select('event_type,violation_type,severity,created_at,violation_details')
    .order('created_at', { ascending: false })
    .limit(300);

  if (res.error) {
    const code = (res.error as { code?: string }).code;
    if (code === '42P01' || code === '42703') {
      return [];
    }
    return [];
  }

  return (res.data ?? []) as DbRiskEventRow[];
}

async function fetchSystemGuardRow(
  client: ReturnType<typeof createClient>,
): Promise<DbSystemGuardRow | null> {
  const primary = await client
    .from('system_guard')
    .select('id,trading_enabled,reason,cooldown_until,circuit_breaker_cooldown_until,updated_at')
    .eq('id', 1)
    .maybeSingle();

  if (!primary.error) {
    return (primary.data ?? null) as DbSystemGuardRow | null;
  }

  const primaryCode = (primary.error as { code?: string }).code;
  if (primaryCode === '42P01') return null;

  if (primaryCode === '42703') {
    const fallback = await client
      .from('system_guard')
      .select('id,trading_enabled,reason,updated_at')
      .eq('id', 1)
      .maybeSingle();
    if (fallback.error) return null;
    return {
      ...(fallback.data as {
        id: number | null;
        trading_enabled: boolean | null;
        reason: string | null;
        updated_at: string | null;
      } | null),
      cooldown_until: null,
      circuit_breaker_cooldown_until: null,
    } as DbSystemGuardRow;
  }

  return null;
}

async function fetchLatestSignalCreatedAt(
  client: ReturnType<typeof createClient>,
): Promise<string | null> {
  const res = await client
    .from('trading_signals')
    .select('created_at')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (res.error) {
    const code = (res.error as { code?: string }).code;
    if (code === '42P01' || code === '42703') return null;
    return null;
  }

  return ((res.data as DbTimestampRow | null)?.created_at ?? null) as string | null;
}

async function fetchLatestRuntimeMetric(
  client: ReturnType<typeof createClient>,
): Promise<DbRuntimeMetricRow | null> {
  const res = await client
    .from('service_runtime_metrics')
    .select('memory_mb,measured_at')
    .eq('service', 'trade-executor')
    .order('measured_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (res.error) {
    const code = (res.error as { code?: string }).code;
    if (code === '42P01' || code === '42703') return null;
    return null;
  }

  return (res.data ?? null) as DbRuntimeMetricRow | null;
}

function emptySkipReasonSummary(): Record<SkipReasonCode, number> {
  return {
    CONFIDENCE_FILTERED: 0,
    RISK_VALIDATION_FAILED: 0,
    SYSTEM_GUARD: 0,
    COOLDOWN_ACTIVE: 0,
  };
}

function normalizeSkipReason(raw: string | null | undefined): SkipReasonCode | null {
  const reason = normalizeSymbol(raw);
  if (!reason) return null;
  if (reason.includes('CONFIDENCE_FILTERED') || reason === 'CONFIDENCE') {
    return 'CONFIDENCE_FILTERED';
  }
  if (
    reason.includes('RISK_VALIDATION_FAILED') ||
    reason.includes('RISK_LIMIT') ||
    reason.includes('EXPOSURE')
  ) {
    return 'RISK_VALIDATION_FAILED';
  }
  if (reason.includes('COOLDOWN')) {
    return 'COOLDOWN_ACTIVE';
  }
  if (reason.includes('SYSTEM_GUARD') || reason.includes('GUARD_BLOCKED')) {
    return 'SYSTEM_GUARD';
  }
  return null;
}

async function fetchSkipReasonSummary(
  client: ReturnType<typeof createClient>,
): Promise<Record<SkipReasonCode, number>> {
  const out = emptySkipReasonSummary();
  const cutoffIso = DateTime.utc().minus({ hours: 24 }).toISO();
  if (!cutoffIso) return out;

  const dropRes = await client
    .from('trade_signal_drop_events')
    .select('reason')
    .gte('created_at', cutoffIso)
    .limit(5000);

  let hasDropEventRows = false;
  if (!dropRes.error) {
    ((dropRes.data ?? []) as Array<{ reason: string | null }>).forEach((row) => {
      hasDropEventRows = true;
      const reason = normalizeSkipReason(row.reason);
      if (!reason) return;
      out[reason] += 1;
    });
  }

  if (!hasDropEventRows) {
    const notificationRes = await client
      .from('notification_events')
      .select('event_type,message,created_at')
      .eq('event_type', 'GUARD_BLOCKED')
      .gte('created_at', cutoffIso)
      .limit(500);

    if (!notificationRes.error) {
      ((notificationRes.data ?? []) as DbNotificationEventRow[]).forEach((row) => {
        const payload = `${row.event_type ?? ''} ${row.message ?? ''}`.toUpperCase();
        if (payload.includes('COOLDOWN')) {
          out.COOLDOWN_ACTIVE += 1;
        } else {
          out.SYSTEM_GUARD += 1;
        }
      });
    }
  }

  return out;
}

function asNullableIsoString(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  return toUtcMillis(value) === null ? null : value;
}

function parseSnapshotLkgPayload(value: unknown): SnapshotLkgPayload | null {
  const payload = asRecord(value);
  if (!payload) return null;

  const timelineRecord = asRecord(payload.timeline);
  const marketRecord = asRecord(payload.marketLastEventAtUtcByMarket);
  const brokerRecord = asRecord(payload.brokerLastSuccessAtUtcByBroker);

  const marketLastEventAtUtcByMarket: Partial<Record<MarketCode, string>> = {};
  MARKET_CODES.forEach((market) => {
    const iso = asNullableIsoString(marketRecord?.[market]);
    if (iso) marketLastEventAtUtcByMarket[market] = iso;
  });

  const brokerLastSuccessAtUtcByBroker: Partial<Record<'UPBIT' | 'KIS' | 'YF', string>> = {};
  (['UPBIT', 'KIS', 'YF'] as const).forEach((broker) => {
    const iso = asNullableIsoString(brokerRecord?.[broker]);
    if (iso) brokerLastSuccessAtUtcByBroker[broker] = iso;
  });

  return {
    timeline: {
      lastDataCollectedAtUtc: asNullableIsoString(timelineRecord?.lastDataCollectedAtUtc),
      lastSignalGeneratedAtUtc: asNullableIsoString(timelineRecord?.lastSignalGeneratedAtUtc),
      lastOrderExecutedAtUtc: asNullableIsoString(timelineRecord?.lastOrderExecutedAtUtc),
    },
    memoryUsageMb: toNullableNumber(payload.memoryUsageMb),
    marketLastEventAtUtcByMarket,
    brokerLastSuccessAtUtcByBroker,
  };
}

async function fetchSnapshotLkgCache(
  client: ReturnType<typeof createClient>,
): Promise<SnapshotLkgPayload | null> {
  const untyped = client as unknown as UntypedSupabaseClient;

  const res = await untyped
    .from('dashboard_api_cache')
    .select('cache_key,payload,updated_at')
    .eq('cache_key', SNAPSHOT_LKG_CACHE_KEY)
    .maybeSingle();

  if (res.error) {
    const code = (res.error as { code?: string }).code;
    if (code === '42P01' || code === '42703') return null;
    return null;
  }

  const row = (res.data ?? null) as DbDashboardApiCacheRow | null;
  if (!row) return null;
  return parseSnapshotLkgPayload(row.payload);
}

async function saveSnapshotLkgCache(
  client: ReturnType<typeof createClient>,
  params: {
    systemStatus: SystemStatus;
    marketHealth: Record<MarketCode, MarketHealth>;
  },
): Promise<void> {
  const untyped = client as unknown as UntypedSupabaseClient;

  const marketLastEventAtUtcByMarket: Partial<Record<MarketCode, string>> = {};
  MARKET_CODES.forEach((market) => {
    const iso = asNullableIsoString(params.marketHealth[market].lastEventAtUtc);
    if (iso) marketLastEventAtUtcByMarket[market] = iso;
  });

  const brokerLastSuccessAtUtcByBroker: Partial<Record<'UPBIT' | 'KIS' | 'YF', string>> = {};
  params.systemStatus.brokers.forEach((broker) => {
    const iso = asNullableIsoString(broker.lastSuccessAtUtc);
    if (!iso) return;
    brokerLastSuccessAtUtcByBroker[broker.broker] = iso;
  });

  const payload: SnapshotLkgPayload = {
    timeline: {
      lastDataCollectedAtUtc: asNullableIsoString(
        params.systemStatus.timeline.lastDataCollectedAtUtc,
      ),
      lastSignalGeneratedAtUtc: asNullableIsoString(
        params.systemStatus.timeline.lastSignalGeneratedAtUtc,
      ),
      lastOrderExecutedAtUtc: asNullableIsoString(
        params.systemStatus.timeline.lastOrderExecutedAtUtc,
      ),
    },
    memoryUsageMb: params.systemStatus.systemHealth.memoryUsageMb,
    marketLastEventAtUtcByMarket,
    brokerLastSuccessAtUtcByBroker,
  };

  const { error } = await untyped.from('dashboard_api_cache').upsert(
    {
      cache_key: SNAPSHOT_LKG_CACHE_KEY,
      payload,
      updated_at: nowUtcIso(),
    },
    { onConflict: 'cache_key' },
  );

  if (error) {
    const code = (error as { code?: string }).code;
    if (code === '42P01' || code === '42703') return;
  }
}

function buildMarketHealth(rows: DbWorkerStatusRow[]): Record<MarketCode, MarketHealth> {
  const now = DateTime.utc();
  const out = {} as Record<MarketCode, MarketHealth>;
  const byService = new Map<string, DbWorkerStatusRow>();

  rows.forEach((row) => {
    const service = String(row.service ?? '').trim();
    if (!service) return;
    byService.set(service, row);
  });

  MARKET_CODES.forEach((market) => {
    const service = MARKET_SERVICE_MAP[market];
    const enabled = MARKET_ENABLED_BY_ENV[market];

    if (!enabled) {
      out[market] = {
        market,
        service,
        state: 'disabled',
        displayStatus: 'STOP',
        lastEventAtUtc: null,
        healthy: false,
        reason: '환경변수로 사용 안함',
      };
      return;
    }

    const row = byService.get(service);
    const state = row?.state ?? null;
    const runMode = row?.run_mode ?? 'MARKET_ONLY';
    const lastEventAtUtc = row?.last_event_at ?? null;

    if (!row) {
      out[market] = {
        market,
        service,
        state: null,
        displayStatus: 'STOP',
        lastEventAtUtc: null,
        healthy: false,
        reason: '중지됨(상태 레코드 없음)',
      };
      return;
    }

    const hasHealthyState = isHealthyWorkerState(state);
    const isOutsideHours = isOutsideTradingWindow(now, market, runMode);
    const eventTime = lastEventAtUtc
      ? DateTime.fromISO(normalizeUtcIso(lastEventAtUtc), { zone: 'utc' })
      : null;
    const isFresh =
      !!eventTime &&
      eventTime.isValid &&
      now.diff(eventTime, 'minutes').minutes <= HEALTH_STALE_MINUTES;
    const sessionStatus = getSessionStatus(now, market);
    const isStoppedState =
      !hasHealthyState &&
      ['STOPPED', 'STOP', 'DISABLED', 'OFFLINE'].includes(normalizeSymbol(state));
    const healthy = hasHealthyState && (isFresh || isOutsideHours);
    const effectiveState = hasHealthyState && isOutsideHours ? 'skipped' : state;
    const displayStatus = isStoppedState ? 'STOP' : sessionStatus;

    out[market] = {
      market,
      service,
      state: effectiveState,
      displayStatus,
      lastEventAtUtc,
      healthy,
      reason: isStoppedState
        ? '중지됨(사용 안함)'
        : healthy
          ? isOutsideHours
            ? `장외(${normalizeRunMode(runMode)})`
            : '정상'
          : !hasHealthyState
            ? `state=${state ?? 'unknown'}`
            : `최근 이벤트 지연(>${HEALTH_STALE_MINUTES}m)`,
    };
  });

  return out;
}

function freshnessStatusByDelay(market: MarketCode, delayMs: number | null): DataFreshnessStatus {
  if (delayMs === null) return 'UNKNOWN';

  const thresholdMs = market === 'CRYPTO' ? 3 * 60 * 1000 : 20 * 60 * 1000;
  return delayMs <= thresholdMs ? 'FRESH' : 'STALE';
}

function resolveBrokerStatus(health: MarketHealth): BrokerConnectivity['status'] {
  if (health.healthy) return 'UP';
  if (health.displayStatus === 'STOP') return 'DOWN';
  return 'DEGRADED';
}

function resolveCooldownUntilUtc(row: DbSystemGuardRow | null): string | null {
  if (!row) return null;
  const generic = typeof row.cooldown_until === 'string' ? row.cooldown_until : null;
  const breaker =
    typeof row.circuit_breaker_cooldown_until === 'string'
      ? row.circuit_breaker_cooldown_until
      : null;
  return generic ?? breaker;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function latestIso(values: Array<string | null | undefined>): string | null {
  let latest: string | null = null;
  let latestMs = -1;

  values.forEach((value) => {
    const ms = toUtcMillis(value ?? null);
    if (ms === null) return;
    if (ms <= latestMs) return;
    latestMs = ms;
    latest = value ?? null;
  });

  return latest;
}

function latestOrderExecutedAt(rows: DbTradeExecutionRow[]): string | null {
  return latestIso(rows.map((row) => row.executed_at ?? row.created_at));
}

function snapshotFreshnessLevel(ageSec: number | null): SystemStatus['snapshotFreshness']['level'] {
  if (ageSec === null) return 'UNKNOWN';
  if (ageSec <= 60) return 'NORMAL';
  if (ageSec <= 180) return 'DELAYED';
  return 'WARNING';
}

function countRecentErrors(riskRows: DbRiskEventRow[], now: DateTime): number {
  const cutoff = now.minus({ hours: 24 }).toMillis();
  return riskRows.filter((row) => {
    const severity = normalizeSymbol(row.severity);
    if (severity !== 'HIGH' && severity !== 'CRITICAL') return false;
    const ms = toUtcMillis(row.created_at);
    if (ms === null) return false;
    return ms >= cutoff;
  }).length;
}

function buildSystemStatus(params: {
  marketHealth: Record<MarketCode, MarketHealth>;
  workerRows: DbWorkerStatusRow[];
  executionRows: DbTradeExecutionRow[];
  positionsCount: number;
  riskRows: DbRiskEventRow[];
  systemGuardRow: DbSystemGuardRow | null;
  lastSignalGeneratedAtUtc: string | null;
  runtimeMetric: DbRuntimeMetricRow | null;
  skipReasonSummary: Record<SkipReasonCode, number>;
  snapshotLkgCache: SnapshotLkgPayload | null;
}): SystemStatus {
  const now = DateTime.utc();
  const tradingMode = inferTradingMode(params.workerRows, params.executionRows);

  const latestCircuitEvent = params.riskRows.find((row) => {
    const payload = [
      normalizeSymbol(row.event_type),
      normalizeSymbol(row.violation_type),
      normalizeSymbol(JSON.stringify(asRecord(row.violation_details) ?? {})),
    ].join(' ');
    return includesKeyword(payload, ['CIRCUIT', 'BREAKER']);
  });

  const circuitSeverity = normalizeSymbol(latestCircuitEvent?.severity);
  let circuitState: SystemStatus['circuitBreaker']['state'] = latestCircuitEvent
    ? circuitSeverity === 'CRITICAL' || circuitSeverity === 'HIGH'
      ? 'TRIGGERED'
      : 'ON'
    : 'OFF';

  const latestDbSyncEvent = params.riskRows.find((row) => {
    const payload = [
      normalizeSymbol(row.event_type),
      normalizeSymbol(row.violation_type),
      normalizeSymbol(JSON.stringify(asRecord(row.violation_details) ?? {})),
    ].join(' ');
    return includesKeyword(payload, ['DB_SYNC', 'SCHEMA', 'RECONCILE']);
  });

  const hasRecentFilledOrder = params.executionRows.some((row) => {
    if (!isFilledExecution(row)) return false;
    const created = row.created_at ?? row.executed_at;
    if (!created) return false;
    const createdAt = DateTime.fromISO(normalizeUtcIso(created), { zone: 'utc' });
    if (!createdAt.isValid) return false;
    return now.diff(createdAt, 'hours').hours <= 24;
  });

  const dbSyncDegraded =
    !!latestDbSyncEvent || (hasRecentFilledOrder && params.positionsCount === 0);

  const brokers: BrokerConnectivity[] = [
    {
      broker: 'UPBIT',
      status: resolveBrokerStatus(params.marketHealth.CRYPTO),
      lastSuccessAtUtc:
        params.marketHealth.CRYPTO.lastEventAtUtc ??
        params.snapshotLkgCache?.brokerLastSuccessAtUtcByBroker?.UPBIT ??
        params.snapshotLkgCache?.marketLastEventAtUtcByMarket?.CRYPTO ??
        null,
      message: params.marketHealth.CRYPTO.reason,
    },
    {
      broker: 'KIS',
      status: resolveBrokerStatus(params.marketHealth.KR),
      lastSuccessAtUtc:
        params.marketHealth.KR.lastEventAtUtc ??
        params.snapshotLkgCache?.brokerLastSuccessAtUtcByBroker?.KIS ??
        params.snapshotLkgCache?.marketLastEventAtUtcByMarket?.KR ??
        null,
      message: params.marketHealth.KR.reason,
    },
    {
      broker: 'YF',
      status: resolveBrokerStatus(params.marketHealth.US),
      lastSuccessAtUtc:
        params.marketHealth.US.lastEventAtUtc ??
        params.snapshotLkgCache?.brokerLastSuccessAtUtcByBroker?.YF ??
        params.snapshotLkgCache?.marketLastEventAtUtcByMarket?.US ??
        null,
      message: params.marketHealth.US.reason,
    },
  ];

  const dataFreshness = MARKET_CODES.map((market) => {
    const lastUpdatedAtUtc =
      params.marketHealth[market].lastEventAtUtc ??
      params.snapshotLkgCache?.marketLastEventAtUtcByMarket?.[market] ??
      null;
    const lastMs = toUtcMillis(lastUpdatedAtUtc);
    const delayMs = lastMs === null ? null : Math.max(0, now.toMillis() - lastMs);
    return {
      market,
      status: freshnessStatusByDelay(market, delayMs),
      lastUpdatedAtUtc,
      delayMs,
    };
  });

  const cooldownUntilUtc = resolveCooldownUntilUtc(params.systemGuardRow);
  const cooldownUntilMs = toUtcMillis(cooldownUntilUtc);
  const cooldownRemainingSec =
    cooldownUntilMs && cooldownUntilMs > now.toMillis()
      ? Math.floor((cooldownUntilMs - now.toMillis()) / 1000)
      : 0;

  if (circuitState === 'OFF' && cooldownRemainingSec > 0) {
    circuitState = 'ON';
  }

  const lastDataCollectedAtUtc =
    latestIso(
      MARKET_CODES.map(
        (market) =>
          params.marketHealth[market].lastEventAtUtc ??
          params.snapshotLkgCache?.marketLastEventAtUtcByMarket?.[market] ??
          null,
      ),
    ) ??
    params.snapshotLkgCache?.timeline?.lastDataCollectedAtUtc ??
    null;
  const lastOrderExecutedAtUtc =
    latestOrderExecutedAt(params.executionRows) ??
    params.snapshotLkgCache?.timeline?.lastOrderExecutedAtUtc ??
    null;
  const lastSignalGeneratedAtUtc =
    params.lastSignalGeneratedAtUtc ??
    params.snapshotLkgCache?.timeline?.lastSignalGeneratedAtUtc ??
    null;
  const freshnessAnchorUtc = latestIso([
    lastDataCollectedAtUtc,
    lastSignalGeneratedAtUtc,
    lastOrderExecutedAtUtc,
  ]);
  const freshnessAnchorMs = toUtcMillis(freshnessAnchorUtc);
  const snapshotAgeSec =
    freshnessAnchorMs === null
      ? null
      : Math.max(0, Math.floor((now.toMillis() - freshnessAnchorMs) / 1000));

  const guardByToggle = params.systemGuardRow?.trading_enabled === false;
  const guardByCooldown = cooldownRemainingSec > 0;
  const guardByCircuit = circuitState !== 'OFF';
  const hasBrokerDown = brokers.some((broker) => broker.status === 'DOWN');
  const hasError = dbSyncDegraded || hasBrokerDown;
  const hasGuard = guardByToggle || guardByCooldown || guardByCircuit;
  const systemState: SystemStatus['systemState'] = hasError
    ? 'ERROR'
    : hasGuard
      ? 'GUARD'
      : 'RUNNING';

  const memoryUsageMb = toNullableNumber(
    params.runtimeMetric?.memory_mb ?? params.snapshotLkgCache?.memoryUsageMb ?? null,
  );

  return {
    systemState,
    tradingMode,
    timeline: {
      lastDataCollectedAtUtc,
      lastSignalGeneratedAtUtc,
      lastOrderExecutedAtUtc,
    },
    snapshotFreshness: {
      ageSec: snapshotAgeSec,
      level: snapshotFreshnessLevel(snapshotAgeSec),
      checkedAtUtc: nowUtcIso(),
    },
    circuitBreaker: {
      state: circuitState,
      reason: latestCircuitEvent
        ? (latestCircuitEvent.violation_type ?? latestCircuitEvent.event_type ?? 'risk_events')
        : null,
      triggeredAtUtc: latestCircuitEvent?.created_at ?? null,
      cooldownUntilUtc,
      cooldownRemainingSec,
    },
    systemHealth: {
      dbConnection: 'UP',
      memoryUsageMb,
      recentErrorCount24h: countRecentErrors(params.riskRows, now),
    },
    skipReasonSummary: {
      ...emptySkipReasonSummary(),
      ...params.skipReasonSummary,
    },
    dbSync: {
      status: dbSyncDegraded ? 'DEGRADED' : 'OK',
      reason: dbSyncDegraded
        ? (latestDbSyncEvent?.violation_type ??
          latestDbSyncEvent?.event_type ??
          'filled 주문은 있으나 positions 반영 상태 확인 필요')
        : '정상',
      checkedAtUtc: nowUtcIso(),
    },
    brokers,
    dataFreshness,
  };
}

export async function GET(req: Request) {
  const auth = await requireApiUser();
  if (auth instanceof NextResponse) return auth;

  const force = new URL(req.url).searchParams.get('force') === '1';
  const nowMs = DateTime.utc().toMillis();

  if (!force && cacheEntry && cacheEntry.expiresAtMs > nowMs) {
    return NextResponse.json({
      ...cacheEntry.body,
      meta: { ...cacheEntry.body.meta, cacheHit: true },
    });
  }

  try {
    const client = getSupabaseClient();

    const [
      positionsRes,
      tradeExecutionsRes,
      dailyRes,
      workerRows,
      riskRows,
      systemGuardRow,
      lastSignalGeneratedAtUtc,
      runtimeMetric,
      skipReasonSummary,
      snapshotLkgCache,
    ] = await Promise.all([
      client.from('positions').select('broker,market,symbol,qty,avg_price,updated_at').gt('qty', 0),
      client
        .from('trades')
        .select('broker,market,symbol,side,status,qty,price,metadata,created_at,executed_at')
        .order('created_at', { ascending: true })
        .limit(5000),
      client
        .from('daily_trading_stats')
        .select(
          'date,total_trades,successful_trades,failed_trades,total_buy_amount,total_sell_amount',
        )
        .order('date', { ascending: false })
        .limit(180),
      fetchWorkerRows(client),
      fetchRecentRiskRows(client),
      fetchSystemGuardRow(client),
      fetchLatestSignalCreatedAt(client),
      fetchLatestRuntimeMetric(client),
      fetchSkipReasonSummary(client),
      fetchSnapshotLkgCache(client),
    ]);

    if (positionsRes.error) throw new Error(`positions 조회 실패: ${positionsRes.error.message}`);
    if (tradeExecutionsRes.error) {
      throw new Error(`trades 조회 실패: ${tradeExecutionsRes.error.message}`);
    }
    if (dailyRes.error) throw new Error(`daily_trading_stats 조회 실패: ${dailyRes.error.message}`);

    const positionRows = (positionsRes.data ?? []) as DbPositionRow[];
    const executionRows = (tradeExecutionsRes.data ?? []) as DbTradeExecutionRow[];
    const dailyRows = ((dailyRes.data ?? []) as DbDailyStatsRow[]) ?? [];

    const symbolsByMarket: Record<MarketCode, Set<string>> = {
      CRYPTO: new Set<string>(),
      KR: new Set<string>(),
      US: new Set<string>(),
    };

    positionRows.forEach((row) => {
      const market = normalizeMarket(row.market);
      const symbol = normalizeSymbol(row.symbol);
      if (!market || !symbol) return;
      symbolsByMarket[market].add(symbol);
    });

    const [kisPrices, upbitPrices, usPrices, realCashByMarket] = await Promise.all([
      fetchLatestKisPrices(client, Array.from(symbolsByMarket.KR)),
      fetchLatestUpbitPrices(client, Array.from(symbolsByMarket.CRYPTO)),
      fetchLatestUsPrices(client, Array.from(symbolsByMarket.US)),
      fetchLatestAccountCashByMarket(client),
    ]);

    const pnlStateByKey = new Map<string, PnlState>();
    const cashByMarket: Record<MarketCode, Big> = {
      CRYPTO: new Big(0),
      KR: new Big(0),
      US: new Big(0),
    };

    executionRows.forEach((row) => {
      if (!isFilledExecution(row)) return;

      const market = parseMarketFromExecution(row);
      const side = parseExecutionSide(row.side);
      const symbol = normalizeSymbol(row.symbol);
      const broker = normalizeSymbol(row.broker) || 'UNKNOWN';
      if (!market || !side || !symbol) return;

      const qty = asBigOrZero(row.qty);
      const price = asBigOrZero(row.price);
      if (qty.lte(0) || price.lte(0)) return;

      const key = buildPositionKey(broker, market, symbol);
      const state = pnlStateByKey.get(key) ?? {
        qty: new Big(0),
        cost: new Big(0),
        realized: new Big(0),
      };

      if (side === 'BUY') {
        state.qty = state.qty.plus(qty);
        state.cost = state.cost.plus(price.times(qty));
        cashByMarket[market] = cashByMarket[market].minus(price.times(qty));
      } else {
        const sellQty = state.qty.gt(0) ? (state.qty.lt(qty) ? state.qty : qty) : new Big(0);
        const avgCost = state.qty.gt(0) ? state.cost.div(state.qty) : price;
        const realized = price.minus(avgCost).times(sellQty);

        state.realized = state.realized.plus(realized);
        state.qty = state.qty.minus(sellQty);
        state.cost = state.cost.minus(avgCost.times(sellQty));
        cashByMarket[market] = cashByMarket[market].plus(price.times(qty));
      }

      pnlStateByKey.set(key, state);
    });

    const byMarketAccumulator: Record<MarketCode, Omit<MarketPortfolioSummary, 'weightPct'>> = {
      CRYPTO: {
        market: 'CRYPTO',
        asset: '0',
        invested: '0',
        cash: '0',
        realizedPnl: '0',
        unrealizedPnl: '0',
        pnl: '0',
        pnlRatePct: null,
        positionCount: 0,
      },
      KR: {
        market: 'KR',
        asset: '0',
        invested: '0',
        cash: '0',
        realizedPnl: '0',
        unrealizedPnl: '0',
        pnl: '0',
        pnlRatePct: null,
        positionCount: 0,
      },
      US: {
        market: 'US',
        asset: '0',
        invested: '0',
        cash: '0',
        realizedPnl: '0',
        unrealizedPnl: '0',
        pnl: '0',
        pnlRatePct: null,
        positionCount: 0,
      },
    };

    const positions: SnapshotPosition[] = [];

    positionRows.forEach((row) => {
      const market = normalizeMarket(row.market);
      const broker = normalizeSymbol(row.broker) || 'UNKNOWN';
      const symbol = normalizeSymbol(row.symbol);
      const qty = asBigOrZero(row.qty);
      const avgPrice = asBigOrZero(row.avg_price);
      if (!market || !symbol || qty.lte(0)) return;

      const key = buildPositionKey(broker, market, symbol);
      const pnlState = pnlStateByKey.get(key);
      const realizedPnl = (pnlState?.realized ?? new Big(0)).toFixed(2);
      const fallbackAvgPrice =
        pnlState && pnlState.qty.gt(0) && pnlState.cost.gt(0)
          ? pnlState.cost.div(pnlState.qty)
          : null;
      const effectiveAvgPrice = avgPrice.gt(0) ? avgPrice : fallbackAvgPrice;
      const costBasisKnown = !!effectiveAvgPrice && effectiveAvgPrice.gt(0);
      const invested =
        costBasisKnown && effectiveAvgPrice ? qty.times(effectiveAvgPrice) : new Big(0);

      let priceEntry: PriceEntry | undefined;

      if (market === 'CRYPTO') {
        priceEntry =
          upbitPrices.get(symbol) ?? upbitPrices.get(`KRW-${normalizeCryptoSymbol(symbol)}`);
      } else if (market === 'KR') {
        priceEntry = kisPrices.get(symbol) ?? kisPrices.get(normalizeKrSymbol(symbol));
      } else {
        priceEntry = usPrices.get(symbol);
      }

      const currentPrice = priceEntry?.price ?? null;
      const priceAvailable = currentPrice !== null;
      const marketValue = currentPrice ? qty.times(currentPrice) : null;
      const unrealizedPnl = marketValue && costBasisKnown ? marketValue.minus(invested) : null;
      const pnl = unrealizedPnl
        ? unrealizedPnl.plus(asBigOrZero(realizedPnl))
        : asBigOrZero(realizedPnl);
      const pnlRatePct =
        costBasisKnown && invested.gt(0) ? pnl.div(invested).times(100).toFixed(2) : null;
      const notes: string[] = [];
      if (!costBasisKnown) notes.push('평단 미확인');
      if (!priceAvailable && market === 'CRYPTO') notes.push('거래지원종료(시세없음)');
      const note = notes.length > 0 ? notes.join(' / ') : null;

      positions.push({
        id: key,
        broker,
        market,
        symbol,
        qty: qty.toFixed(8),
        avgPrice: costBasisKnown && effectiveAvgPrice ? effectiveAvgPrice.toFixed(8) : null,
        currentPrice: currentPrice ? currentPrice.toFixed(8) : null,
        invested: invested.toFixed(2),
        marketValue: marketValue ? marketValue.toFixed(2) : null,
        realizedPnl,
        unrealizedPnl: unrealizedPnl ? unrealizedPnl.toFixed(2) : null,
        pnl: pnl.toFixed(2),
        pnlRatePct,
        updatedAtUtc: row.updated_at,
        priceUpdatedAtUtc: priceEntry?.updatedAtUtc ?? null,
        costBasisKnown,
        priceAvailable,
        note,
      });

      const target = byMarketAccumulator[market];
      const asset = asBigOrZero(target.asset).plus(marketValue ?? invested);
      const marketRealized = asBigOrZero(target.realizedPnl).plus(asBigOrZero(realizedPnl));
      const marketUnrealized = asBigOrZero(target.unrealizedPnl).plus(unrealizedPnl ?? new Big(0));
      const marketInvested = asBigOrZero(target.invested).plus(invested);
      const marketPnl = marketRealized.plus(marketUnrealized);

      target.asset = asset.toFixed(2);
      target.invested = marketInvested.toFixed(2);
      target.realizedPnl = marketRealized.toFixed(2);
      target.unrealizedPnl = marketUnrealized.toFixed(2);
      target.pnl = marketPnl.toFixed(2);
      target.pnlRatePct = marketInvested.gt(0)
        ? marketPnl.div(marketInvested).times(100).toFixed(2)
        : null;
      target.positionCount += 1;
    });

    MARKET_CODES.forEach((market) => {
      const target = byMarketAccumulator[market];
      const resolvedCash = realCashByMarket[market] ?? cashByMarket[market];
      target.cash = resolvedCash.toFixed(2);
      target.asset = asBigOrZero(target.asset).plus(resolvedCash).toFixed(2);
    });

    positions.sort((a, b) => {
      const aPnl = asBigOrZero(a.pnl);
      const bPnl = asBigOrZero(b.pnl);
      if (aPnl.eq(bPnl)) return a.symbol.localeCompare(b.symbol);
      return bPnl.gt(aPnl) ? 1 : -1;
    });

    const totalAsset = MARKET_CODES.reduce(
      (acc, market) => acc.plus(asBigOrZero(byMarketAccumulator[market].asset)),
      new Big(0),
    );
    const totalInvested = MARKET_CODES.reduce(
      (acc, market) => acc.plus(asBigOrZero(byMarketAccumulator[market].invested)),
      new Big(0),
    );
    const totalCash = MARKET_CODES.reduce(
      (acc, market) => acc.plus(asBigOrZero(byMarketAccumulator[market].cash)),
      new Big(0),
    );
    const totalRealized = MARKET_CODES.reduce(
      (acc, market) => acc.plus(asBigOrZero(byMarketAccumulator[market].realizedPnl)),
      new Big(0),
    );
    const totalUnrealized = MARKET_CODES.reduce(
      (acc, market) => acc.plus(asBigOrZero(byMarketAccumulator[market].unrealizedPnl)),
      new Big(0),
    );
    const totalPnl = totalRealized.plus(totalUnrealized);

    const byMarket = {} as Record<MarketCode, MarketPortfolioSummary>;
    MARKET_CODES.forEach((market) => {
      const value = byMarketAccumulator[market];
      const weightPct = totalAsset.gt(0)
        ? asBigOrZero(value.asset).div(totalAsset).times(100).toFixed(2)
        : '0.00';

      byMarket[market] = {
        ...value,
        weightPct,
      };
    });
    const marketHealth = buildMarketHealth(workerRows);
    const systemStatus = buildSystemStatus({
      marketHealth,
      workerRows,
      executionRows,
      positionsCount: positions.length,
      riskRows,
      systemGuardRow,
      lastSignalGeneratedAtUtc,
      runtimeMetric,
      skipReasonSummary,
      snapshotLkgCache,
    });

    await saveSnapshotLkgCache(client, {
      systemStatus,
      marketHealth,
    });

    const body: OpsSnapshot = {
      meta: {
        generatedAtUtc: nowUtcIso(),
        force,
        ttlSeconds: Math.floor(CACHE_TTL_MS / 1000),
        cacheHit: false,
      },
      updatedAt: nowUtcIso(),
      systemStatus,
      total: {
        asset: formatMoney(totalAsset),
        invested: formatMoney(totalInvested),
        cash: formatMoney(totalCash),
        realizedPnl: formatMoney(totalRealized),
        unrealizedPnl: formatMoney(totalUnrealized),
        pnl: formatMoney(totalPnl),
        pnlRatePct: totalInvested.gt(0) ? totalPnl.div(totalInvested).times(100).toFixed(2) : null,
        positionCount: positions.length,
      },
      byMarket,
      marketHealth,
      positions,
      performance: computePerformance(dailyRows),
    };

    cacheEntry = {
      expiresAtMs: nowMs + CACHE_TTL_MS,
      body,
    };

    return NextResponse.json(body);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'snapshot API unknown error';
    return NextResponse.json(
      {
        error: {
          code: 'SNAPSHOT_FETCH_FAILED',
          message,
        },
      },
      { status: 500 },
    );
  }
}
