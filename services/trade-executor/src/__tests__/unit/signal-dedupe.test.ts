import { describe, expect, it } from 'vitest';
import { dedupeLatestSignalsByMarketSymbol } from '../../decision/signal-dedupe.js';

type TestSignal = {
  id: string;
  market: 'CRYPTO' | 'KRX' | 'US';
  symbol: string;
};

describe('dedupeLatestSignalsByMarketSymbol', () => {
  it('동일 심볼 신호가 여러 개면 최신 1건만 유지한다', () => {
    const input: TestSignal[] = [
      { id: 's3', market: 'CRYPTO', symbol: 'KRW-BTC' },
      { id: 's2', market: 'CRYPTO', symbol: 'KRW-BTC' },
      { id: 's1', market: 'CRYPTO', symbol: 'KRW-BTC' },
    ];

    const result = dedupeLatestSignalsByMarketSymbol(input);

    expect(result.latestSignals.map((signal) => signal.id)).toEqual(['s3']);
    expect(result.supersededSignals.map((signal) => signal.id)).toEqual(['s2', 's1']);
  });

  it('시장+심볼이 다르면 모두 유지한다', () => {
    const input: TestSignal[] = [
      { id: 'c1', market: 'CRYPTO', symbol: 'KRW-BTC' },
      { id: 'k1', market: 'KRX', symbol: '005930' },
      { id: 'u1', market: 'US', symbol: 'AAPL' },
    ];

    const result = dedupeLatestSignalsByMarketSymbol(input);

    expect(result.latestSignals.map((signal) => signal.id)).toEqual(['c1', 'k1', 'u1']);
    expect(result.supersededSignals).toHaveLength(0);
  });

  it('서로 다른 시장의 같은 심볼 문자열은 별개로 취급한다', () => {
    const input: TestSignal[] = [
      { id: 'c1', market: 'CRYPTO', symbol: 'AAPL' },
      { id: 'u1', market: 'US', symbol: 'AAPL' },
      { id: 'u2', market: 'US', symbol: 'AAPL' },
    ];

    const result = dedupeLatestSignalsByMarketSymbol(input);

    expect(result.latestSignals.map((signal) => signal.id)).toEqual(['c1', 'u1']);
    expect(result.supersededSignals.map((signal) => signal.id)).toEqual(['u2']);
  });
});
