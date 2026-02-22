/**
 * 추적 종목 로더 (DB)
 */

import { supabase } from './db/supabase.js';
import type { Nullable } from '@workspace/shared-utils';

export type TrackedSymbol = {
  id: number;
  broker: string;
  market: string;
  broker_code: string;
  symbol: string;
  name: Nullable<string>;
  is_active: boolean;
  poll_interval_ms: number;
};

const FALLBACK_POLL_INTERVAL_MS = 5000;

async function loadKisOpenPositionSymbols(): Promise<string[]> {
  const { data, error } = await supabase
    .from('positions')
    .select('symbol')
    .eq('broker', 'KIS')
    .in('market', ['KR', 'KRX'])
    .gt('qty', 0)
    .limit(200);

  if (error) {
    console.log('[kis-collector] positions load skip:', error.message);
    return [];
  }

  if (!Array.isArray(data)) return [];

  return Array.from(
    new Set(
      data
        .map((row) => (typeof row.symbol === 'string' ? row.symbol.trim() : ''))
        .filter((symbol) => symbol.length > 0),
    ),
  );
}

export async function loadActiveKisKrxSymbols() {
  const { data, error } = await supabase
    .from('tracked_symbols')
    .select('id,broker,market,broker_code,symbol,name,is_active,poll_interval_ms')
    .eq('is_active', true)
    .eq('broker', 'KIS')
    .in('market', ['KR', 'KRX'])
    .order('id', { ascending: true });

  if (error) throw new Error(error.message);
  const tracked = (data ?? []) as TrackedSymbol[];
  const openPositionSymbols = await loadKisOpenPositionSymbols();
  const openPositionSet = new Set(openPositionSymbols);
  const trackedMap = new Map(tracked.map((item) => [item.symbol, item]));

  const prioritized: TrackedSymbol[] = [];

  // 1) 보유 종목 최우선
  for (const symbol of openPositionSymbols) {
    const existing = trackedMap.get(symbol);
    if (existing) {
      prioritized.push(existing);
      continue;
    }

    prioritized.push({
      id: 0,
      broker: 'KIS',
      market: 'KRX',
      broker_code: symbol,
      symbol,
      name: null,
      is_active: true,
      poll_interval_ms: FALLBACK_POLL_INTERVAL_MS,
    });
  }

  // 2) 나머지 tracked_symbols
  for (const symbol of tracked) {
    if (openPositionSet.has(symbol.symbol)) continue;
    prioritized.push(symbol);
  }

  return prioritized;
}
