import { NextResponse } from 'next/server';
import { DateTime } from 'luxon';
import { createClient } from '@supabase/supabase-js';
import { getUnconsumedSignals } from '@workspace/db-client';
import { nowIso, type Nullable } from '@workspace/shared-utils';
import { envServer } from '@/lib/env.server';
import { requireApiUser } from '@/lib/auth/require-api-user';
import type { RejectReason } from '@/types/api/trade-history';
import type {
  SignalQueueStatus,
  TradingSignalDTO,
  TradingSignalsResponse,
} from '@/types/api/trading-signals';

export const runtime = 'nodejs';

type ApiMarketCode = 'CRYPTO' | 'KR' | 'US';
type DbMarketCode = 'CRYPTO' | 'KRX' | 'US';

type TradeSignalRow = {
  id: Nullable<string>;
  symbol: Nullable<string>;
  market: Nullable<string>;
  broker: Nullable<string>;
  side: Nullable<string>;
  status: Nullable<string>;
  qty: Nullable<number | string>;
  price: Nullable<number | string>;
  metadata: unknown;
  created_at: Nullable<string>;
};

let supabase: ReturnType<typeof createClient> | null = null;

function getSupabase() {
  if (!supabase) {
    supabase = createClient(envServer('SUPABASE_URL'), envServer('SUPABASE_KEY'), {
      auth: { persistSession: false },
    });
  }
  return supabase;
}

function normalizeInputMarket(raw: string | null): ApiMarketCode | null {
  const value = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (!value) return null;
  if (value === 'CRYPTO' || value === 'COIN') return 'CRYPTO';
  if (value === 'KR' || value === 'KRX' || value === 'KOREA') return 'KR';
  if (value === 'US' || value === 'USA' || value === 'NYSE' || value === 'NASDAQ') return 'US';
  return null;
}

function toDbMarket(market: ApiMarketCode | null): DbMarketCode | undefined {
  if (!market) return undefined;
  if (market === 'KR') return 'KRX';
  return market;
}

function toApiMarket(market: string | null | undefined): ApiMarketCode {
  if (String(market ?? '').toUpperCase() === 'KRX') return 'KR';
  return (String(market ?? 'US').toUpperCase() as ApiMarketCode) ?? 'US';
}

function toRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function toNumberOrZero(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toStringOrNull(value: unknown): string | null {
  if (typeof value === 'string') {
    const normalized = value.trim();
    return normalized.length > 0 ? normalized : null;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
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

function inferQueueStatus(raw: string | null | undefined): SignalQueueStatus {
  const status = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (status === 'FILLED' || status === 'DONE' || status === 'SUCCESS' || status === 'COMPLETED') {
    return 'EXECUTED';
  }
  if (
    status.includes('REJECT') ||
    status.includes('FAIL') ||
    status.includes('ERROR') ||
    status.includes('BLOCKED') ||
    status.includes('CANCEL')
  ) {
    return 'REJECTED';
  }
  return 'PENDING';
}

function inferSignalType(raw: string | null | undefined): 'BUY' | 'SELL' | 'HOLD' {
  const side = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (side === 'SELL' || side === 'S') return 'SELL';
  if (side === 'BUY' || side === 'B') return 'BUY';
  return 'HOLD';
}

function parseIsoToMillis(iso: string | null): number {
  if (!iso) return 0;
  const dt = DateTime.fromISO(iso, { setZone: true });
  if (!dt.isValid) return 0;
  return dt.toMillis();
}

export async function GET(req: Request) {
  try {
    const auth = await requireApiUser();
    if (auth instanceof NextResponse) return auth;

    const url = new URL(req.url);
    const marketParam = url.searchParams.get('market');
    const queueStatusParam = toStringOrNull(url.searchParams.get('queueStatus'))?.toUpperCase();
    const minConfidenceParam = url.searchParams.get('minConfidence');

    const market = normalizeInputMarket(marketParam);
    const minConfidence = minConfidenceParam ? parseFloat(minConfidenceParam) : 0;

    if (marketParam && !market) {
      return NextResponse.json(
        { error: { message: 'Invalid market parameter (CRYPTO | KR | US)' } },
        { status: 400 },
      );
    }

    if (queueStatusParam) {
      const valid: SignalQueueStatus[] = ['PENDING', 'EXECUTED', 'REJECTED'];
      if (!valid.includes(queueStatusParam as SignalQueueStatus)) {
        return NextResponse.json(
          { error: { message: 'Invalid queueStatus parameter' } },
          { status: 400 },
        );
      }
    }

    if (Number.isNaN(minConfidence) || minConfidence < 0 || minConfidence > 1) {
      return NextResponse.json(
        { error: { message: 'Invalid minConfidence parameter (must be 0-1)' } },
        { status: 400 },
      );
    }

    const [pendingSignals, tradesRes] = await Promise.all([
      getUnconsumedSignals({
        market: toDbMarket(market),
        minConfidence: minConfidence > 0 ? minConfidence : undefined,
      }),
      getSupabase()
        .from('trades')
        .select('id,symbol,market,broker,side,status,qty,price,metadata,created_at')
        .order('created_at', { ascending: false })
        .limit(180),
    ]);

    if (tradesRes.error) {
      throw new Error(`trades 조회 실패: ${tradesRes.error.message}`);
    }

    const pendingMapped: TradingSignalDTO[] = pendingSignals.map((signal) => ({
      ...signal,
      market: toApiMarket(signal.market),
      queue_status: 'PENDING',
      reject_reason: null,
      decision_summary: signal.reason ?? null,
      risk_decision: null,
    }));

    const tradeMapped: TradingSignalDTO[] = ((tradesRes.data ?? []) as TradeSignalRow[])
      .map((row) => {
        const metadata = toRecord(row.metadata) ?? {};
        const queueStatus = inferQueueStatus(row.status);
        const confidence = toNumberOrZero(
          metadata.confidence ?? metadata.signal_confidence ?? metadata.ai_confidence,
        );

        const rejectReason = normalizeRejectReason(
          metadata.reject_reason ??
            metadata.rejectReason ??
            metadata.violation_type ??
            metadata.reason_code ??
            metadata.error_code,
        );

        const entryPrice = String(
          metadata.entry_price ?? metadata.entryPrice ?? metadata.requested_price ?? row.price ?? 0,
        );
        const targetPrice = String(metadata.target_price ?? metadata.targetPrice ?? 0);
        const stopLoss = String(
          metadata.stop_price ?? metadata.stopPrice ?? metadata.stop_loss ?? 0,
        );
        const createdAt = row.created_at ?? nowIso();
        const broker: 'KIS' | 'UPBIT' =
          String(row.broker ?? '').toUpperCase() === 'KIS' ? 'KIS' : 'UPBIT';

        return {
          id: `trade-${row.id ?? createdAt}`,
          symbol: row.symbol ?? '',
          market: toApiMarket(row.market),
          broker,
          signal_type: inferSignalType(row.side),
          queue_status: queueStatus,
          reject_reason: rejectReason,
          entry_price: entryPrice,
          target_price: targetPrice,
          stop_loss: stopLoss,
          confidence,
          reason:
            toStringOrNull(
              metadata.error_summary ??
                metadata.error ??
                metadata.reason ??
                metadata.message ??
                metadata.note,
            ) ?? null,
          decision_summary:
            toStringOrNull(metadata.decision_summary ?? metadata.decisionSummary) ?? null,
          risk_decision:
            toStringOrNull(
              metadata.risk_decision ??
                metadata.riskDecision ??
                metadata.risk_summary ??
                metadata.riskSummary,
            ) ?? null,
          indicators: toRecord(metadata.indicators),
          created_at: createdAt,
          consumed_at: createdAt,
          ai_analysis_id: toStringOrNull(metadata.ai_analysis_id ?? metadata.aiAnalysisId),
        };
      })
      .filter((item) => (market ? item.market === market : true))
      .filter((item) => item.queue_status !== 'PENDING')
      .filter((item) => item.confidence >= minConfidence);

    const merged = [...pendingMapped, ...tradeMapped]
      .filter((item) => (market ? item.market === market : true))
      .filter((item) => (queueStatusParam ? item.queue_status === queueStatusParam : true))
      .sort((a, b) => parseIsoToMillis(b.created_at) - parseIsoToMillis(a.created_at));

    const limited = merged.slice(0, 120);
    const avgConfidence =
      limited.length > 0
        ? limited.reduce((sum, signal) => sum + signal.confidence, 0) / limited.length
        : 0;

    const response: TradingSignalsResponse = {
      signals: limited,
      meta: {
        total: limited.length,
        averageConfidence: parseFloat(avgConfidence.toFixed(3)),
        generatedAtUtc: nowIso(),
      },
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('[trading-signals API] Error:', error);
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
