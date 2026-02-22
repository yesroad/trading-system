import { getSupabase } from './client.js';
import type { Nullable } from './types.js';
import { createLogger, nowIso } from '@workspace/shared-utils';
import Big from 'big.js';

const logger = createLogger('db-client:positions');

export type PositionRow = {
  broker: string;
  market: string;
  symbol: string;
  qty: number;
  avg_price: Nullable<number>;
  updated_at: string;
};

type PositionSnapshotItem = {
  symbol: string;
  qty: string;
  avg_price?: string | null;
};

type InsertError = {
  code?: string;
  message?: string;
};

export type SyncPositionsSnapshotResult = {
  upserted: number;
  zeroed: number;
  existing: number;
};

function isMissingColumnError(error: InsertError | null, column: string): boolean {
  if (!error) return false;
  const message = error.message ?? '';
  const isMissingColumnCode = error.code === 'PGRST204' || error.code === '42703';
  return (
    message.includes(column) &&
    (isMissingColumnCode || message.includes('schema cache') || message.includes('column'))
  );
}

async function updatePositionWithOptionalUpdatedAt(params: {
  broker: string;
  market: string;
  symbol: string;
  updateData: {
    qty: string;
    avg_price: string;
  };
}): Promise<void> {
  const supabase = getSupabase();
  const { broker, market, symbol, updateData } = params;

  let { error } = await supabase
    .from('positions')
    .update({
      ...updateData,
      updated_at: nowIso(),
    })
    .eq('broker', broker)
    .eq('market', market)
    .eq('symbol', symbol);

  if (error && isMissingColumnError(error, 'updated_at')) {
    const retry = await supabase
      .from('positions')
      .update(updateData)
      .eq('broker', broker)
      .eq('market', market)
      .eq('symbol', symbol);
    error = retry.error;
  }

  if (error) {
    throw new Error(`positions update failed (${symbol}): ${error.message}`);
  }
}

async function insertPositionWithOptionalTimestamps(params: {
  broker: string;
  market: string;
  symbol: string;
  qty: string;
  avg_price: string;
}): Promise<void> {
  const supabase = getSupabase();
  const payload = {
    broker: params.broker,
    market: params.market,
    symbol: params.symbol,
    qty: params.qty,
    avg_price: params.avg_price,
  };

  const attempts: Array<{
    data: {
      broker: string;
      market: string;
      symbol: string;
      qty: string;
      avg_price: string;
      created_at?: string;
      updated_at?: string;
    };
  }> = [
    {
      data: { ...payload, created_at: nowIso(), updated_at: nowIso() },
    },
    {
      data: { ...payload, created_at: nowIso() },
    },
    {
      data: { ...payload, updated_at: nowIso() },
    },
    {
      data: payload,
    },
  ];

  let lastError: InsertError | null = null;
  for (let index = 0; index < attempts.length; index += 1) {
    const { error } = await supabase.from('positions').insert(attempts[index].data);
    if (!error) return;

    lastError = error;
    const hasNextAttempt = index < attempts.length - 1;
    if (
      !hasNextAttempt ||
      (!isMissingColumnError(error, 'created_at') && !isMissingColumnError(error, 'updated_at'))
    ) {
      break;
    }
  }

  throw new Error(`positions insert failed (${params.symbol}): ${lastError?.message ?? 'unknown'}`);
}

function normalizeAmountString(value: string | null | undefined): string {
  if (!value || value.trim().length === 0) return '0';

  try {
    const parsed = new Big(value.trim());
    return parsed.gt(0) ? parsed.toString() : '0';
  } catch {
    return '0';
  }
}

function toNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * 크립토 포지션 조회
 * - market='CRYPTO' AND qty > 0 인 종목만
 */
export async function loadCryptoPositions(params: {
  broker?: string;
  limit?: number;
}): Promise<PositionRow[]> {
  const broker = params.broker || 'UPBIT';
  const limit = Math.max(1, Math.min(2000, Math.floor(params.limit ?? 500)));

  const supabase = getSupabase();

  const { data, error } = await supabase
    .from('positions')
    .select('broker,market,symbol,qty,avg_price,updated_at')
    .eq('broker', broker)
    .eq('market', 'CRYPTO')
    .order('updated_at', { ascending: false })
    .limit(limit);

  if (error) throw new Error(error.message);

  const rows = Array.isArray(data) ? data : [];
  const out: PositionRow[] = [];

  for (const r of rows) {
    const brokerVal = (r as { broker?: unknown }).broker;
    const market = (r as { market?: unknown }).market;
    const symbol = (r as { symbol?: unknown }).symbol;
    const qtyRaw = (r as { qty?: unknown }).qty;
    const avgRaw = (r as { avg_price?: unknown }).avg_price;
    const updated_at = (r as { updated_at?: unknown }).updated_at;

    if (typeof brokerVal !== 'string') continue;
    if (typeof market !== 'string') continue;
    if (typeof symbol !== 'string' || symbol.length === 0) continue;

    const qty = toNumber(qtyRaw);
    if (qty === null || qty <= 0) continue;

    const avg_price = toNumber(avgRaw);
    if (typeof updated_at !== 'string') continue;

    out.push({
      broker: brokerVal,
      market,
      symbol,
      qty,
      avg_price,
      updated_at,
    });
  }

  return out;
}

/**
 * 포지션 스냅샷 동기화
 * - snapshot에 없는 기존 포지션은 qty=0으로 유지(삭제하지 않음)
 */
export async function syncPositionsSnapshot(params: {
  broker: string;
  market: string;
  snapshot: PositionSnapshotItem[];
}): Promise<SyncPositionsSnapshotResult> {
  const { broker, market, snapshot } = params;
  const supabase = getSupabase();

  const { data: existingRows, error } = await supabase
    .from('positions')
    .select('symbol,qty,avg_price')
    .eq('broker', broker)
    .eq('market', market);

  if (error) {
    throw new Error(`positions load failed: ${error.message}`);
  }

  const existing = Array.isArray(existingRows) ? existingRows : [];
  const existingMap = new Map<
    string,
    {
      qty: string;
      avg_price: string;
    }
  >();

  for (const row of existing) {
    const symbol = typeof row.symbol === 'string' ? row.symbol : '';
    if (!symbol) continue;
    const qty = normalizeAmountString(
      typeof row.qty === 'string' ? row.qty : typeof row.qty === 'number' ? String(row.qty) : '0',
    );
    const avg = normalizeAmountString(
      typeof row.avg_price === 'string'
        ? row.avg_price
        : typeof row.avg_price === 'number'
          ? String(row.avg_price)
          : '0',
    );
    existingMap.set(symbol, { qty, avg_price: avg });
  }

  const incomingMap = new Map<string, { qty: string; avg_price: string }>();
  for (const item of snapshot) {
    const symbol = item.symbol.trim().toUpperCase();
    if (!symbol) continue;
    incomingMap.set(symbol, {
      qty: normalizeAmountString(item.qty),
      avg_price: normalizeAmountString(item.avg_price),
    });
  }

  let upserted = 0;
  let zeroed = 0;

  for (const [symbol, incoming] of incomingMap) {
    const current = existingMap.get(symbol);

    if (!current) {
      await insertPositionWithOptionalTimestamps({
        broker,
        market,
        symbol,
        qty: incoming.qty,
        avg_price: incoming.avg_price,
      });
      upserted += 1;
      continue;
    }

    if (current.qty === incoming.qty && current.avg_price === incoming.avg_price) {
      // 값이 동일해도 스냅샷 신선도 유지를 위해 updated_at은 갱신한다.
      await updatePositionWithOptionalUpdatedAt({
        broker,
        market,
        symbol,
        updateData: {
          qty: incoming.qty,
          avg_price: incoming.avg_price,
        },
      });
      upserted += 1;
      continue;
    }

    await updatePositionWithOptionalUpdatedAt({
      broker,
      market,
      symbol,
      updateData: {
        qty: incoming.qty,
        avg_price: incoming.avg_price,
      },
    });
    upserted += 1;
  }

  for (const [symbol, current] of existingMap) {
    if (incomingMap.has(symbol)) continue;
    if (Number(current.qty) <= 0) continue;

    await updatePositionWithOptionalUpdatedAt({
      broker,
      market,
      symbol,
      updateData: {
        qty: '0',
        avg_price: current.avg_price,
      },
    });
    zeroed += 1;
  }

  logger.info('positions snapshot synced', {
    broker,
    market,
    existing: existingMap.size,
    incoming: incomingMap.size,
    upserted,
    zeroed,
  });

  return {
    upserted,
    zeroed,
    existing: existingMap.size,
  };
}
