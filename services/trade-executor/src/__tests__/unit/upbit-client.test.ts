import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpbitClient } from '../../brokers/upbit/client.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('UpbitClient SELL precheck', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let client: UpbitClient;

  beforeEach(() => {
    process.env.UPBIT_ACCESS_KEY = 'test-access-key';
    process.env.UPBIT_SECRET_KEY = 'test-secret-key';
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    client = new UpbitClient();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('보유 수량이 없으면 SELL을 SKIPPED 처리한다', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, [{ currency: 'FLOW', balance: '1', locked: '1' }]),
    );

    const result = await client.placeOrder({
      market: 'CRYPTO',
      symbol: 'KRW-FLOW',
      side: 'SELL',
      orderType: 'MARKET',
      quantity: '1',
      price: null,
    });

    expect(result.status).toBe('SKIPPED');
    expect(result.message).toContain('보유 수량 없음');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('최소 주문금액 미달이면 SELL을 SKIPPED 처리한다', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, [{ currency: 'FLOW', balance: '0.1', locked: '0' }]))
      .mockResolvedValueOnce(jsonResponse(200, [{ trade_price: 10000 }]));

    const result = await client.placeOrder({
      market: 'CRYPTO',
      symbol: 'KRW-FLOW',
      side: 'SELL',
      orderType: 'MARKET',
      quantity: '0.1',
      price: null,
    });

    expect(result.status).toBe('SKIPPED');
    expect(result.message).toContain('최소 주문금액 미달');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('보유 가능 수량보다 큰 SELL 요청은 가능 수량으로 보정한다', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, [{ currency: 'FLOW', balance: '1.0', locked: '0.2' }]),
      )
      .mockResolvedValueOnce(jsonResponse(200, [{ trade_price: 10000 }]))
      .mockResolvedValueOnce(jsonResponse(201, { uuid: 'ord-123' }));

    const result = await client.placeOrder({
      market: 'CRYPTO',
      symbol: 'KRW-FLOW',
      side: 'SELL',
      orderType: 'MARKET',
      quantity: '3',
      price: null,
    });

    expect(result.status).toBe('SUCCESS');
    expect(result.requestedQty).toBe('0.8');

    const orderCall = fetchMock.mock.calls[2];
    const orderInit = orderCall?.[1];
    const orderBody = JSON.parse(String(orderInit?.body)) as { volume?: string };
    expect(orderBody.volume).toBe('0.8');
  });

  it('비조치성 매도 오류는 FAILED 대신 SKIPPED로 매핑한다', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, [{ currency: 'FLOW', balance: '1.0', locked: '0' }]))
      .mockResolvedValueOnce(jsonResponse(200, [{ trade_price: 10000 }]))
      .mockResolvedValueOnce(
        jsonResponse(400, { error: { message: '주문 가능한 금액(FLOW)이 부족합니다.' } }),
      );

    const result = await client.placeOrder({
      market: 'CRYPTO',
      symbol: 'KRW-FLOW',
      side: 'SELL',
      orderType: 'MARKET',
      quantity: '1',
      price: null,
    });

    expect(result.status).toBe('SKIPPED');
    expect(result.message).toContain('[SKIPPED]');
  });

  it('최소 주문금액 미달 BUY는 사전 SKIPPED 처리한다', async () => {
    const result = await client.placeOrder({
      market: 'CRYPTO',
      symbol: 'KRW-CYBER',
      side: 'BUY',
      orderType: 'MARKET',
      quantity: '3.29770178454545454545',
      price: '946',
    });

    expect(result.status).toBe('SKIPPED');
    expect(result.message).toContain('최소 주문금액 미달');
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('KRW 가용 잔고가 주문금액보다 부족하면 BUY를 SKIPPED 처리한다', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, [{ currency: 'KRW', balance: '3000', locked: '0' }]),
    );

    const result = await client.placeOrder({
      market: 'CRYPTO',
      symbol: 'KRW-CYBER',
      side: 'BUY',
      orderType: 'MARKET',
      quantity: '6',
      price: '1000',
    });

    expect(result.status).toBe('SKIPPED');
    expect(result.message).toContain('KRW 잔고 부족');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('비조치성 매수 오류도 FAILED 대신 SKIPPED로 매핑한다', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, [{ currency: 'KRW', balance: '100000', locked: '0' }]),
      )
      .mockResolvedValueOnce(
        jsonResponse(400, { error: { message: '최소주문금액 이상으로 주문해주세요' } }),
      );

    const result = await client.placeOrder({
      market: 'CRYPTO',
      symbol: 'KRW-CYBER',
      side: 'BUY',
      orderType: 'MARKET',
      quantity: '10',
      price: '1000',
    });

    expect(result.status).toBe('SKIPPED');
    expect(result.message).toContain('[SKIPPED]');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
