import { createLogger } from '@workspace/shared-utils';
import { getSupabase } from './client.js';

const logger = createLogger('db-client:market-prices');
const DISABLED_SOURCE_KEYS = new Set<string>();

type SupportedMarket = 'CRYPTO' | 'KRX' | 'US';

type PriceSource = {
  table: string;
  symbolColumn: string;
  priceColumn: string;
  timeColumn: string;
  filters?: Array<{ column: string; value: string }>;
};

type PriceRow = Record<string, unknown>;
type QueryErrorLike = {
  message?: string;
  code?: string;
};

export type LatestStoredPrice = {
  price: string;
  asOf: string | null;
  table: string;
  symbolColumn: string;
  timeColumn: string;
};

const PRICE_SOURCES: Record<SupportedMarket, PriceSource[]> = {
  CRYPTO: [
    {
      table: 'upbit_candles',
      symbolColumn: 'market',
      priceColumn: 'close',
      timeColumn: 'candle_time_utc',
      filters: [{ column: 'timeframe', value: '1m' }],
    },
    {
      table: 'upbit_candles',
      symbolColumn: 'market',
      priceColumn: 'close',
      timeColumn: 'candle_time_utc',
    },
    {
      table: 'upbit_candles',
      symbolColumn: 'market',
      priceColumn: 'close',
      timeColumn: 'candle_time',
    },
  ],
  KRX: [
    {
      table: 'kis_price_ticks',
      symbolColumn: 'symbol',
      priceColumn: 'price',
      timeColumn: 'ts',
    },
    {
      table: 'kis_candles',
      symbolColumn: 'symbol',
      priceColumn: 'close',
      timeColumn: 'candle_time',
    },
  ],
  US: [
    {
      table: 'equity_bars',
      symbolColumn: 'symbol',
      priceColumn: 'close',
      timeColumn: 'ts',
      filters: [{ column: 'timeframe', value: '15m' }],
    },
    {
      table: 'equity_bars',
      symbolColumn: 'symbol',
      priceColumn: 'close',
      timeColumn: 'ts',
    },
    {
      table: 'yf_candles',
      symbolColumn: 'symbol',
      priceColumn: 'close',
      timeColumn: 'candle_time',
    },
  ],
};

function normalizeMarket(market: string): SupportedMarket | null {
  const upper = market.trim().toUpperCase();
  if (upper === 'KR') return 'KRX';
  if (upper === 'CRYPTO' || upper === 'KRX' || upper === 'US') {
    return upper;
  }
  return null;
}

function normalizeSymbol(market: SupportedMarket, symbol: string): string {
  if (market === 'CRYPTO' && !symbol.startsWith('KRW-')) {
    return `KRW-${symbol}`;
  }
  return symbol;
}

function parsePositivePrice(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return String(value);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return trimmed;
    }
  }

  return null;
}

function parseAsOf(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }
  return null;
}

function sourceKey(source: PriceSource): string {
  const filterKey = (source.filters ?? [])
    .map((filter) => `${filter.column}=${filter.value}`)
    .sort()
    .join('&');

  return [
    source.table,
    source.symbolColumn,
    source.priceColumn,
    source.timeColumn,
    filterKey,
  ].join('|');
}

function isUndefinedColumnError(error: QueryErrorLike): boolean {
  if (error.code === '42703') return true;

  const normalized = String(error.message ?? '').toLowerCase();
  return normalized.includes('column') && normalized.includes('does not exist');
}

export async function getLatestStoredPrice(params: {
  market: string;
  symbol: string;
}): Promise<LatestStoredPrice | null> {
  const market = normalizeMarket(params.market);
  if (!market) {
    logger.warn('지원하지 않는 마켓으로 현재가 조회 스킵', {
      market: params.market,
      symbol: params.symbol,
    });
    return null;
  }

  const symbol = normalizeSymbol(market, params.symbol);
  const supabase = getSupabase();
  const sources = PRICE_SOURCES[market];
  let lastErrorMessage: string | null = null;

  for (const source of sources) {
    const key = sourceKey(source);
    if (DISABLED_SOURCE_KEYS.has(key)) {
      continue;
    }

    let query = supabase
      .from(source.table)
      .select(`${source.priceColumn},${source.timeColumn}`)
      .eq(source.symbolColumn, symbol);

    if (source.filters && source.filters.length > 0) {
      for (const filter of source.filters) {
        query = query.eq(filter.column, filter.value);
      }
    }

    const { data, error } = await query.order(source.timeColumn, { ascending: false }).limit(1).maybeSingle();

    if (error) {
      const queryError = error as unknown as QueryErrorLike;
      if (isUndefinedColumnError(queryError)) {
        DISABLED_SOURCE_KEYS.add(key);
        logger.info('현재가 조회 소스 스키마 불일치 자동 비활성화', {
          market,
          symbol,
          table: source.table,
          symbolColumn: source.symbolColumn,
          timeColumn: source.timeColumn,
          priceColumn: source.priceColumn,
          error: queryError.message ?? 'unknown',
          code: queryError.code ?? null,
        });
        continue;
      }

      lastErrorMessage = `${source.table}.${source.timeColumn}: ${error.message}`;
      logger.warn('현재가 조회 소스 실패', {
        market,
        symbol,
        table: source.table,
        symbolColumn: source.symbolColumn,
        timeColumn: source.timeColumn,
        priceColumn: source.priceColumn,
        error: error.message,
      });
      continue;
    }

    if (!data) {
      continue;
    }

    const row = data as unknown as PriceRow;
    const parsedPrice = parsePositivePrice(row[source.priceColumn]);
    if (!parsedPrice) {
      continue;
    }

    return {
      price: parsedPrice,
      asOf: parseAsOf(row[source.timeColumn]),
      table: source.table,
      symbolColumn: source.symbolColumn,
      timeColumn: source.timeColumn,
    };
  }

  if (lastErrorMessage) {
    logger.warn('모든 현재가 조회 소스 실패', {
      market,
      symbol,
      error: lastErrorMessage,
    });
  }

  return null;
}
