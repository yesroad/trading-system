import { describe, expect, it } from 'vitest';
import { calculateRealizedPnLFromTrades } from '../../risk/circuit-breaker.js';

type TestTrade = Record<string, unknown>;

function buildTrade(params: {
  side: 'BUY' | 'SELL';
  qty: string;
  price: string;
  symbol?: string;
  market?: string;
  broker?: string;
  fee?: string;
  tax?: string;
}): TestTrade {
  return {
    side: params.side,
    qty: params.qty,
    price: params.price,
    symbol: params.symbol ?? 'KRW-FLOW',
    market: params.market ?? 'CRYPTO',
    broker: params.broker ?? 'UPBIT',
    fee_amount: params.fee ?? '0',
    tax_amount: params.tax ?? '0',
  };
}

describe('calculateRealizedPnLFromTrades', () => {
  it('매수만 있으면 실현손익은 0이어야 한다', () => {
    const { realizedPnL, unmatchedSellCount } = calculateRealizedPnLFromTrades([
      buildTrade({ side: 'BUY', qty: '10', price: '100' }),
    ]);

    expect(realizedPnL.toString()).toBe('0');
    expect(unmatchedSellCount).toBe(0);
  });

  it('매수 후 매도 시 매칭된 수량 기준으로 실현손익을 계산해야 한다', () => {
    const { realizedPnL, unmatchedSellCount } = calculateRealizedPnLFromTrades([
      buildTrade({ side: 'BUY', qty: '2', price: '100', fee: '1' }),
      buildTrade({ side: 'SELL', qty: '1', price: '120', fee: '1' }),
    ]);

    // BUY 총원가 201 -> 1개당 100.5
    // SELL 순수익 119 -> 실현손익 18.5
    expect(realizedPnL.toString()).toBe('18.5');
    expect(unmatchedSellCount).toBe(0);
  });

  it('보유수량보다 많은 매도는 초과분을 실현손익 계산에서 제외해야 한다', () => {
    const { realizedPnL, unmatchedSellCount } = calculateRealizedPnLFromTrades([
      buildTrade({ side: 'BUY', qty: '1', price: '100' }),
      buildTrade({ side: 'SELL', qty: '2', price: '110' }),
    ]);

    // 1개만 매칭: 실현손익 +10, 초과 1개는 제외
    expect(realizedPnL.toString()).toBe('10');
    expect(unmatchedSellCount).toBe(1);
  });

  it('기초 보유분 추정 불가 SELL은 실현손익에서 제외해야 한다', () => {
    const { realizedPnL, unmatchedSellCount } = calculateRealizedPnLFromTrades([
      buildTrade({ side: 'SELL', qty: '1', price: '110' }),
    ]);

    expect(realizedPnL.toString()).toBe('0');
    expect(unmatchedSellCount).toBe(1);
  });
});
