import { NextResponse } from 'next/server';
import { DateTime } from 'luxon';
import { createClient } from '@supabase/supabase-js';
import { nowIso, type Nullable } from '@workspace/shared-utils';
import { envServer } from '@/lib/env.server';
import { requireApiUser } from '@/lib/auth/require-api-user';
import type {
  ExitReason,
  RejectReason,
  TradeExecutionDTO,
  TradeHistoryTab,
  TradeHistoryResponse,
  TradeStatus,
} from '@/types/api/trade-history';

export const runtime = 'nodejs';

let supabase: ReturnType<typeof createClient> | null = null;

type JsonRecord = Record<string, unknown>;
type MarketCode = 'CRYPTO' | 'KR' | 'US';

type TradeExecutionRow = {
  id: Nullable<string>;
  broker: Nullable<string>;
  market: Nullable<string>;
  symbol: Nullable<string>;
  side: Nullable<string>;
  status: Nullable<string>;
  qty: Nullable<number | string>;
  price: Nullable<number | string>;
  metadata: unknown;
  created_at: Nullable<string>;
  executed_at: Nullable<string>;
};

type AceLogReasonRow = {
  id: Nullable<string>;
  trade_id: Nullable<string>;
  execution: unknown;
  aspiration: unknown;
};

function getSupabase() {
  if (!supabase) {
    supabase = createClient(envServer('SUPABASE_URL'), envServer('SUPABASE_KEY'), {
      auth: { persistSession: false },
    });
  }
  return supabase;
}

function parsePositiveInt(raw: string | null, fallback: number): number {
  const parsed = Number(raw ?? '');
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toSafeNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }

  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}

function toNullableNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toRecord(value: unknown): JsonRecord | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as JsonRecord;
  }
  return null;
}

function toStringOrNull(value: unknown): string | null {
  if (typeof value === 'string') {
    const normalized = value.trim();
    return normalized.length > 0 ? normalized : null;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

function normalizeMarket(raw: unknown): MarketCode | null {
  const value = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (!value) return null;
  if (value === 'CRYPTO' || value === 'COIN') return 'CRYPTO';
  if (value === 'KR' || value === 'KRX' || value === 'KOREA') return 'KR';
  if (value === 'US' || value === 'USA' || value === 'NASDAQ' || value === 'NYSE') return 'US';
  return null;
}

function inferMarketFromSymbol(symbolRaw: Nullable<string>): MarketCode | null {
  const symbol = String(symbolRaw ?? '')
    .trim()
    .toUpperCase();
  if (!symbol) return null;
  if (symbol.startsWith('KRW-')) return 'CRYPTO';
  if (symbol.startsWith('KRX:') || /^\d{6}$/.test(symbol)) return 'KR';
  return 'US';
}

function resolveMarket(params: {
  market: Nullable<string>;
  symbol: Nullable<string>;
  metadata: JsonRecord;
}): MarketCode | null {
  const fromColumn = normalizeMarket(params.market);
  if (fromColumn) return fromColumn;

  const fromMetadata = normalizeMarket(params.metadata.market);
  if (fromMetadata) return fromMetadata;

  return inferMarketFromSymbol(params.symbol);
}

function toTradeSide(value: unknown): 'BUY' | 'SELL' {
  return String(value ?? '')
    .trim()
    .toUpperCase() === 'SELL'
    ? 'SELL'
    : 'BUY';
}

function pickString(metadata: JsonRecord, keys: string[]): string | null {
  for (const key of keys) {
    const value = toStringOrNull(metadata[key]);
    if (value) return value;
  }
  return null;
}

function pickNumber(metadata: JsonRecord, keys: string[]): number | null {
  for (const key of keys) {
    const value = toNullableNumber(metadata[key]);
    if (value !== null) return value;
  }
  return null;
}

function pickRecord(metadata: JsonRecord, keys: string[]): JsonRecord | null {
  for (const key of keys) {
    const value = toRecord(metadata[key]);
    if (value) return value;
  }
  return null;
}

function pickAceLogId(metadata: JsonRecord): string | null {
  return pickString(metadata, ['aceLogId', 'ace_log_id', 'acelogid']);
}

function pickAceDecisionReason(row: AceLogReasonRow): string | null {
  const execution = toRecord(row.execution) ?? {};
  const aspiration = toRecord(row.aspiration) ?? {};
  return (
    toStringOrNull(execution.reason) ??
    toStringOrNull(execution.decision_reason) ??
    toStringOrNull(aspiration.strategy) ??
    null
  );
}

function containsKeyword(raw: string, keywords: string[]): boolean {
  return keywords.some((keyword) => raw.includes(keyword));
}

function normalizeRejectReason(raw: unknown): RejectReason | null {
  const text = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (!text) return null;
  if (text.includes('INSUFFICIENT_BALANCE') || text.includes('NOT_ENOUGH_BALANCE')) {
    return 'INSUFFICIENT_BALANCE';
  }
  if (text.includes('SELL_WITHOUT_HOLDINGS') || text.includes('WITHOUT_HOLDINGS')) {
    return 'SPOT_SELL_WITHOUT_HOLDINGS';
  }
  if (text.includes('RISK_LIMIT') || text.includes('EXPOSURE_LIMIT')) {
    return 'RISK_LIMIT_EXCEEDED';
  }
  if (text.includes('CIRCUIT_BREAKER')) {
    return 'CIRCUIT_BREAKER_BLOCKED';
  }
  if (text.includes('DATA_STALE') || text.includes('STALE_DATA')) {
    return 'DATA_STALE';
  }
  if (text.includes('DB_SYNC') || text.includes('SCHEMA_CACHE') || text.includes('RECONCILE')) {
    return 'DB_SYNC_DEGRADED';
  }
  return null;
}

function normalizeExitReason(raw: unknown): ExitReason | null {
  const value = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (value === 'TP') return 'TP';
  if (value === 'SL') return 'SL';
  if (value === 'MANUAL') return 'MANUAL';
  if (value === 'CIRCUIT_BREAKER') return 'CIRCUIT_BREAKER';
  if (value === 'FORCE_RECONCILE') return 'FORCE_RECONCILE';
  return null;
}

function normalizeTradeStatus(rawStatus: unknown, metadata: JsonRecord): TradeStatus {
  const status = String(rawStatus ?? '')
    .trim()
    .toUpperCase();
  const isDryRun = metadata.dryRun === true || metadata.dry_run === true;

  const rejectReason = normalizeRejectReason(
    metadata.reject_reason ??
      metadata.rejectReason ??
      metadata.violation_type ??
      metadata.reason_code ??
      metadata.error_code,
  );
  const errorSummary =
    pickString(metadata, ['error_summary', 'errorSummary', 'error', 'message']) ?? '';
  const statusContext = `${status} ${errorSummary}`.toUpperCase();

  if (
    status === 'SKIPPED' ||
    status === 'SIMULATED' ||
    containsKeyword(statusContext, ['SKIP', 'SKIPPED', 'SIMULATED'])
  ) {
    return 'SKIPPED';
  }

  if (
    isDryRun &&
    (status === 'FILLED' ||
      status === 'DONE' ||
      status === 'EXECUTED' ||
      status === 'SUCCESS' ||
      status === 'COMPLETED')
  ) {
    return 'SKIPPED';
  }

  if (status === 'PENDING' || status === 'OPEN' || status === 'WAITING' || status === 'QUEUED') {
    return 'PENDING';
  }

  if (status === 'CANCELED' || status === 'CANCELLED') {
    return 'CANCELED';
  }

  if (containsKeyword(statusContext, ['SYNC_FAILED_DB', 'DB_SYNC', 'SCHEMA_CACHE', 'RECONCILE'])) {
    return 'SYNC_FAILED_DB';
  }

  if (
    rejectReason ||
    containsKeyword(statusContext, ['REJECT', 'RISK_LIMIT', 'INSUFFICIENT_BALANCE', 'BLOCKED'])
  ) {
    return 'REJECTED_RISK';
  }

  if (
    status === 'FILLED' ||
    status === 'DONE' ||
    status === 'EXECUTED' ||
    status === 'SUCCESS' ||
    status === 'COMPLETED'
  ) {
    if (metadata.sync_failed === true || metadata.db_sync_failed === true) {
      return 'SYNC_FAILED_DB';
    }
    return 'SUCCESS';
  }

  if (
    containsKeyword(statusContext, ['FAILED', 'FAIL', 'ERROR', 'TIMEOUT', 'BROKER']) ||
    status === 'REJECTED'
  ) {
    return rejectReason ? 'REJECTED_RISK' : 'FAILED_BROKER';
  }

  return status ? 'FAILED_BROKER' : 'PENDING';
}

function normalizeDateParam(raw: string | null): string | null {
  if (!raw) return null;
  const parsed = DateTime.fromISO(raw, { setZone: true });
  if (parsed.isValid) return parsed.toUTC().toISO();

  const dateOnly = DateTime.fromISO(raw, { zone: 'utc' });
  if (!dateOnly.isValid) return null;
  return dateOnly.endOf('day').toUTC().toISO();
}

function normalizeTab(raw: string | null): TradeHistoryTab | null {
  const normalized = toStringOrNull(raw)?.toUpperCase();
  if (!normalized) return null;
  if (normalized === 'ALL') return 'ALL';
  if (normalized === 'SUCCESS') return 'SUCCESS';
  if (normalized === 'FAILED') return 'FAILED';
  if (normalized === 'SKIPPED') return 'SKIPPED';
  return null;
}

export async function GET(req: Request) {
  try {
    const auth = await requireApiUser();
    if (auth instanceof NextResponse) return auth;

    const url = new URL(req.url);
    const market = normalizeMarket(url.searchParams.get('market'));
    const broker = url.searchParams.get('broker');
    const symbol = url.searchParams.get('symbol')?.trim().toUpperCase() ?? null;
    const keyword = url.searchParams.get('q')?.trim().toUpperCase() ?? null;
    const statusFilter = toStringOrNull(url.searchParams.get('status'))?.toUpperCase() ?? null;
    const tab = normalizeTab(url.searchParams.get('tab'));
    const fromIso = normalizeDateParam(url.searchParams.get('from'));
    const toIso = normalizeDateParam(url.searchParams.get('to'));
    const page = parsePositiveInt(url.searchParams.get('page'), 1);
    const pageSize = clamp(parsePositiveInt(url.searchParams.get('pageSize'), 20), 5, 100);

    if (url.searchParams.get('market') && !market) {
      return NextResponse.json(
        { error: { message: 'Invalid market parameter (CRYPTO | KR | US)' } },
        { status: 400 },
      );
    }

    if (statusFilter) {
      const valid: TradeStatus[] = [
        'SUCCESS',
        'SKIPPED',
        'FAILED_BROKER',
        'REJECTED_RISK',
        'SYNC_FAILED_DB',
        'CANCELED',
        'PENDING',
      ];
      if (!valid.includes(statusFilter as TradeStatus)) {
        return NextResponse.json(
          { error: { message: 'Invalid status parameter' } },
          { status: 400 },
        );
      }
    }

    if (url.searchParams.get('tab') && !tab) {
      return NextResponse.json({ error: { message: 'Invalid tab parameter' } }, { status: 400 });
    }

    const client = getSupabase();

    let query = client
      .from('trades')
      .select('id,broker,market,symbol,side,status,qty,price,metadata,created_at,executed_at')
      .order('created_at', { ascending: false })
      .limit(600);

    if (broker) {
      query = query.eq('broker', broker);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`trades 조회 실패: ${error.message}`);
    }

    const rows = (data ?? []) as TradeExecutionRow[];

    const aceLogIds = new Set<string>();
    const tradeIds = new Set<string>();
    rows.forEach((row) => {
      const metadata = toRecord(row.metadata) ?? {};
      const aceLogId = pickAceLogId(metadata);
      if (aceLogId) {
        aceLogIds.add(aceLogId);
      }
      if (row.id) {
        tradeIds.add(row.id);
      }
    });

    const aceReasonByLogId = new Map<string, string>();
    const aceReasonByTradeId = new Map<string, string>();

    const aceLookups: Promise<void>[] = [];
    if (aceLogIds.size > 0) {
      aceLookups.push(
        (async () => {
          const { data: aceRows, error: aceError } = await client
            .from('ace_logs')
            .select('id,trade_id,execution,aspiration')
            .in('id', Array.from(aceLogIds));
          if (aceError) {
            console.warn('[trade-history API] ace_logs(id) 조회 실패:', aceError.message);
            return;
          }
          ((aceRows ?? []) as AceLogReasonRow[]).forEach((aceRow) => {
            const reason = pickAceDecisionReason(aceRow);
            if (!reason) return;
            if (aceRow.id) {
              aceReasonByLogId.set(aceRow.id, reason);
            }
            if (aceRow.trade_id) {
              aceReasonByTradeId.set(aceRow.trade_id, reason);
            }
          });
        })(),
      );
    }

    if (tradeIds.size > 0) {
      aceLookups.push(
        (async () => {
          const { data: aceRows, error: aceError } = await client
            .from('ace_logs')
            .select('id,trade_id,execution,aspiration')
            .in('trade_id', Array.from(tradeIds));
          if (aceError) {
            console.warn('[trade-history API] ace_logs(trade_id) 조회 실패:', aceError.message);
            return;
          }
          ((aceRows ?? []) as AceLogReasonRow[]).forEach((aceRow) => {
            const reason = pickAceDecisionReason(aceRow);
            if (!reason) return;
            if (aceRow.id) {
              aceReasonByLogId.set(aceRow.id, reason);
            }
            if (aceRow.trade_id) {
              aceReasonByTradeId.set(aceRow.trade_id, reason);
            }
          });
        })(),
      );
    }

    if (aceLookups.length > 0) {
      await Promise.all(aceLookups);
    }

    const mapped: TradeExecutionDTO[] = rows.map((row) => {
      const metadata = toRecord(row.metadata) ?? {};
      const aceLogId = pickAceLogId(metadata);
      const normalizedMarket = resolveMarket({
        market: row.market,
        symbol: row.symbol,
        metadata,
      });
      const tradeStatus = normalizeTradeStatus(row.status, metadata);
      const rejectReason = normalizeRejectReason(
        metadata.reject_reason ??
          metadata.rejectReason ??
          metadata.violation_type ??
          metadata.reason_code ??
          metadata.error_code,
      );

      const qty = toSafeNumber(row.qty);
      const price = toSafeNumber(row.price);
      const requestedPrice =
        pickNumber(metadata, ['requested_price', 'requestedPrice', 'order_price', 'quote_price']) ??
        null;
      const executedQty = pickNumber(metadata, ['executed_qty', 'executedQty']) ?? qty;
      const executedPrice = pickNumber(metadata, ['executed_price', 'executedPrice']) ?? price;
      const createdAt = row.created_at ?? row.executed_at ?? '';
      const executedAt = row.executed_at ?? null;
      const errorSummary =
        pickString(metadata, ['error_summary', 'errorSummary', 'error', 'message']) ?? null;
      const decisionReason =
        (aceLogId ? aceReasonByLogId.get(aceLogId) : null) ??
        (row.id ? aceReasonByTradeId.get(row.id) : null) ??
        pickString(metadata, [
          'decision_reason',
          'decisionReason',
          'reason',
          'signal_reason',
          'entry_reason',
        ]) ??
        null;
      const riskDecisionSummary =
        pickString(metadata, ['risk_decision_summary', 'riskDecisionSummary', 'risk_summary']) ??
        decisionReason;

      const entryPrice = pickNumber(metadata, ['entry_price', 'entryPrice']);
      const targetPrice = pickNumber(metadata, ['target_price', 'targetPrice', 'tp_price']);
      const stopPrice = pickNumber(metadata, ['stop_price', 'stopPrice', 'sl_price', 'stop_loss']);
      const exitPrice = pickNumber(metadata, ['exit_price', 'exitPrice']) ?? executedPrice;
      const outcome = normalizeExitReason(
        metadata.exit_reason ?? metadata.exitReason ?? metadata.outcome,
      );

      return {
        id: row.id ?? '',
        broker: row.broker ?? '',
        symbol: row.symbol ?? '',
        side: toTradeSide(row.side),
        status: row.status ?? '',
        trade_status: tradeStatus,
        reject_reason: rejectReason,
        error_summary: errorSummary,
        decision_reason: decisionReason,
        risk_decision_summary: riskDecisionSummary,
        quantity: qty,
        price,
        requested_price: requestedPrice,
        executed_qty: executedQty,
        executed_price: executedPrice,
        pnl_amount: pickNumber(metadata, ['pnl_amount', 'pnlAmount', 'realized_pnl']),
        pnl_rate_pct: pickNumber(metadata, ['pnl_rate_pct', 'pnlRatePct']),
        market: normalizedMarket,
        metadata,
        request_payload: pickRecord(metadata, ['request_payload', 'requestPayload', 'request']),
        broker_response: pickRecord(metadata, ['broker_response', 'brokerResponse', 'response']),
        trace_id: pickString(metadata, ['trace_id', 'traceId', 'order_id', 'orderId']),
        entry_price: entryPrice,
        target_price: targetPrice,
        stop_price: stopPrice,
        exit_price: exitPrice,
        outcome,
        no_protection:
          metadata.no_protection === true ||
          metadata.noProtection === true ||
          (toTradeSide(row.side) === 'SELL' && (targetPrice === null || stopPrice === null)),
        executed_at: executedAt,
        created_at: createdAt,
      };
    });

    const filtered = mapped.filter((trade) => {
      if (market && trade.market !== market) return false;
      if (symbol && !trade.symbol.toUpperCase().includes(symbol)) return false;
      if (keyword) {
        const haystack = `${trade.symbol} ${trade.trace_id ?? ''} ${trade.error_summary ?? ''}`
          .trim()
          .toUpperCase();
        if (!haystack.includes(keyword)) return false;
      }
      if (statusFilter && trade.trade_status !== statusFilter) return false;

      if (tab === 'SUCCESS' && trade.trade_status !== 'SUCCESS') return false;
      if (tab === 'SKIPPED' && trade.trade_status !== 'SKIPPED') return false;
      if (
        tab === 'FAILED' &&
        (trade.trade_status === 'SUCCESS' ||
          trade.trade_status === 'PENDING' ||
          trade.trade_status === 'SKIPPED')
      ) {
        return false;
      }

      if (fromIso || toIso) {
        const ts = DateTime.fromISO(trade.created_at, { setZone: true });
        if (!ts.isValid) return false;
        if (fromIso) {
          const from = DateTime.fromISO(fromIso, { setZone: true });
          if (from.isValid && ts < from) return false;
        }
        if (toIso) {
          const to = DateTime.fromISO(toIso, { setZone: true });
          if (to.isValid && ts > to) return false;
        }
      }

      return true;
    });

    const start = (page - 1) * pageSize;
    const pageItems = filtered.slice(start, start + pageSize);

    const response: TradeHistoryResponse = {
      trades: pageItems,
      meta: {
        total: filtered.length,
        page,
        pageSize,
        hasMore: start + pageItems.length < filtered.length,
        generatedAtUtc: nowIso(),
      },
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('[trade-history API] Error:', error);
    return NextResponse.json(
      {
        error: {
          message: error instanceof Error ? error.message : 'Unknown error',
        },
      },
      { status: 500 },
    );
  }
}
