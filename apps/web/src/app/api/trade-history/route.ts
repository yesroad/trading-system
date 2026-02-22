import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { envServer } from '@/lib/env.server';
import { requireApiUser } from '@/lib/auth/require-api-user';
import { nowIso, type Nullable } from '@workspace/shared-utils';
import type { TradeHistoryResponse, TradeExecutionDTO } from '@/types/api/trade-history';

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

function getSupabase() {
  if (!supabase) {
    supabase = createClient(envServer('SUPABASE_URL'), envServer('SUPABASE_KEY'), {
      auth: { persistSession: false },
    });
  }
  return supabase;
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

function toMetadata(value: unknown): JsonRecord {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as JsonRecord;
  }
  return {};
}

function toTradeSide(value: unknown): 'BUY' | 'SELL' {
  return String(value ?? '')
    .trim()
    .toUpperCase() === 'SELL'
    ? 'SELL'
    : 'BUY';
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

export async function GET(req: Request) {
  try {
    const auth = await requireApiUser();
    if (auth instanceof NextResponse) return auth;

    const url = new URL(req.url);
    const market = normalizeMarket(url.searchParams.get('market'));
    const broker = url.searchParams.get('broker');

    if (url.searchParams.get('market') && !market) {
      return NextResponse.json(
        { error: { message: 'Invalid market parameter (CRYPTO | KR | US)' } },
        { status: 400 },
      );
    }

    const client = getSupabase();

    // 기본 쿼리
    let query = client
      .from('trades')
      .select('id,broker,market,symbol,side,status,qty,price,metadata,created_at,executed_at')
      .order('created_at', { ascending: false })
      .limit(100);

    // Broker 필터
    if (broker) {
      query = query.eq('broker', broker);
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(`trades 조회 실패: ${error.message}`);
    }

    // trades 스키마를 기준으로 응답 구성 (기존 DTO 필드명 유지)
    const rows = (data ?? []) as TradeExecutionRow[];
    const trades: TradeExecutionDTO[] = rows.map((row) => {
      const metadata = toMetadata(row.metadata);
      const normalizedMarket = resolveMarket({
        market: row.market,
        symbol: row.symbol,
        metadata,
      });
      const qty = toSafeNumber(row.qty);
      const price = toSafeNumber(row.price);
      const createdAt = row.executed_at ?? row.created_at ?? '';

      return {
        id: row.id ?? '',
        broker: row.broker ?? '',
        symbol: row.symbol ?? '',
        side: toTradeSide(row.side),
        status: row.status ?? '',
        quantity: qty,
        price,
        executed_qty: qty,
        executed_price: price,
        market: normalizedMarket,
        metadata,
        created_at: createdAt,
      };
    });

    // Market 필터 (응답 기준)
    const filtered = market ? trades.filter((trade) => trade.market === market) : trades;

    const response: TradeHistoryResponse = {
      trades: filtered,
      meta: {
        total: filtered.length,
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
