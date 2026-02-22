import { createHash } from 'crypto';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import Big from 'big.js';
import { requireEnv } from '@workspace/shared-utils';
import { TRADING_CONFIG } from '../../config/trading.js';
import type { BrokerClient, OrderRequest, OrderResult } from '../types.js';

const BASE_URL = 'https://api.upbit.com/v1';

type UpbitTickerRow = {
  trade_price?: number;
};

type UpbitAccountRow = {
  currency?: string;
  balance?: string;
  locked?: string;
};

type UpbitOrderResponse = {
  uuid?: string;
  error?: {
    name?: string;
    message?: string;
  };
};

const UPBIT_MIN_ORDER_NOTIONAL_KRW = new Big(5000);

function createAuthToken(payloadParams?: Record<string, string>): string {
  const accessKey = requireEnv('UPBIT_ACCESS_KEY');
  const secretKey = requireEnv('UPBIT_SECRET_KEY');

  const payload: Record<string, string> = {
    access_key: accessKey,
    nonce: uuidv4(),
  };

  if (payloadParams && Object.keys(payloadParams).length > 0) {
    const qs = new URLSearchParams(payloadParams).toString();
    const queryHash = createHash('sha512').update(qs, 'utf-8').digest('hex');

    payload.query_hash = queryHash;
    payload.query_hash_alg = 'SHA512';
  }

  return jwt.sign(payload, secretKey);
}

function normalizeMarketCode(symbol: string): string {
  return symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`;
}

function marketCodeToCurrency(marketCode: string): string {
  return marketCode.startsWith('KRW-') ? marketCode.slice(4) : marketCode;
}

function parsePositiveOrZero(value: string | undefined): Big {
  if (!value || value.trim().length === 0) return new Big(0);
  try {
    const parsed = new Big(value);
    return parsed.gt(0) ? parsed : new Big(0);
  } catch {
    return new Big(0);
  }
}

function isNonActionableOrderError(message: string): boolean {
  const normalized = message.replace(/\s+/g, '').toLowerCase();
  return (
    normalized.includes('주문가능한최소금액') ||
    normalized.includes('최소주문금액이상으로주문해주세요') ||
    normalized.includes('최소금액은5000krw') ||
    normalized.includes('최소주문금액') ||
    normalized.includes('다음마켓에없는종목') ||
    normalized.includes('주문가능한금액(') ||
    normalized.includes('주문가능한금액이부족') ||
    normalized.includes('잔고가부족') ||
    normalized.includes('insufficientbalance') ||
    normalized.includes('insufficientfunds') ||
    normalized.includes('minimumordernotional') ||
    normalized.includes('minimumorderamount') ||
    normalized.includes('marketnotfound')
  );
}

export class UpbitClient implements BrokerClient {
  public readonly broker = 'UPBIT' as const;

  private async fetchAccounts(): Promise<UpbitAccountRow[]> {
    const token = createAuthToken();
    const res = await fetch(`${BASE_URL}/accounts`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Upbit 잔고 조회 실패(${res.status}): ${text}`);
    }

    const body = (await res.json()) as unknown;
    return Array.isArray(body) ? (body as UpbitAccountRow[]) : [];
  }

  private async getAvailableBalance(currency: string): Promise<Big> {
    const accounts = await this.fetchAccounts();
    const account = accounts.find((row) => row.currency?.toUpperCase() === currency.toUpperCase());

    if (!account) return new Big(0);

    const balance = parsePositiveOrZero(account.balance);
    const locked = parsePositiveOrZero(account.locked);
    const available = balance.minus(locked);
    return available.gt(0) ? available : new Big(0);
  }

  async getCurrentPrice(params: {
    market: OrderRequest['market'];
    symbol: string;
  }): Promise<number | null> {
    if (params.market !== 'CRYPTO') return null;

    const marketCode = normalizeMarketCode(params.symbol);

    const res = await fetch(`${BASE_URL}/ticker?markets=${encodeURIComponent(marketCode)}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
      },
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Upbit 현재가 조회 실패(${res.status}): ${text}`);
    }

    const data = (await res.json()) as UpbitTickerRow[];
    const row = Array.isArray(data) ? data[0] : null;
    const tradePrice = row?.trade_price;

    return typeof tradePrice === 'number' && Number.isFinite(tradePrice) ? tradePrice : null;
  }

  async placeOrder(request: OrderRequest): Promise<OrderResult> {
    const dryRun = request.dryRun ?? TRADING_CONFIG.dryRun;

    if (request.market !== 'CRYPTO') {
      return {
        broker: this.broker,
        market: request.market,
        symbol: request.symbol,
        side: request.side,
        orderType: request.orderType,
        requestedQty: request.quantity,
        requestedPrice: request.price ?? null,
        status: 'SKIPPED',
        dryRun,
        message: `UPBIT는 CRYPTO 시장만 지원 (market=${request.market})`,
      };
    }

    if (dryRun) {
      return {
        broker: this.broker,
        market: request.market,
        symbol: request.symbol,
        side: request.side,
        orderType: request.orderType,
        requestedQty: request.quantity,
        requestedPrice: request.price ?? null,
        status: 'SKIPPED',
        dryRun: true,
        message: 'DRY_RUN enabled: order not sent',
      };
    }

    const marketCode = normalizeMarketCode(request.symbol);
    let requestedQtyForResult = request.quantity;

    let params: Record<string, string>;

    if (request.side === 'BUY') {
      // 시장가 매수: ord_type=price, price=KRW 주문금액
      const price = request.price ? new Big(request.price) : new Big(0);
      const qty = new Big(request.quantity);
      const total = price.times(qty);

      if (total.lt(UPBIT_MIN_ORDER_NOTIONAL_KRW)) {
        return {
          broker: this.broker,
          market: request.market,
          symbol: request.symbol,
          side: request.side,
          orderType: request.orderType,
          requestedQty: request.quantity,
          requestedPrice: request.price ?? null,
          status: 'SKIPPED',
          dryRun,
          message: `[SKIPPED] 최소 주문금액 미달 (추정 ${total.toFixed(0)} KRW < 5000 KRW)`,
        };
      }

      try {
        const availableKrw = await this.getAvailableBalance('KRW');
        if (availableKrw.gt(0) && total.gt(availableKrw)) {
          return {
            broker: this.broker,
            market: request.market,
            symbol: request.symbol,
            side: request.side,
            orderType: request.orderType,
            requestedQty: request.quantity,
            requestedPrice: request.price ?? null,
            status: 'SKIPPED',
            dryRun,
            message: `[SKIPPED] KRW 잔고 부족 (주문 ${total.toFixed(0)} KRW > 가용 ${availableKrw.toFixed(0)} KRW)`,
          };
        }
      } catch {
        // 잔고 조회 실패 시 기존 경로로 주문을 시도하고, 브로커 응답으로 최종 판정한다.
      }

      params = {
        market: marketCode,
        side: 'bid',
        ord_type: 'price',
        price: total.toString(),
      };
    } else {
      let sellQty = new Big(request.quantity);
      const sellCurrency = marketCodeToCurrency(marketCode);

      try {
        const availableQty = await this.getAvailableBalance(sellCurrency);
        if (availableQty.lte(0)) {
          return {
            broker: this.broker,
            market: request.market,
            symbol: request.symbol,
            side: request.side,
            orderType: request.orderType,
            requestedQty: request.quantity,
            requestedPrice: request.price ?? null,
            status: 'SKIPPED',
            dryRun,
            message: `[SKIPPED] 보유 수량 없음 (${sellCurrency})`,
          };
        }

        if (sellQty.gt(availableQty)) {
          sellQty = availableQty;
        }
      } catch {
        // 잔고 조회 실패 시 기존 경로로 주문을 시도하고, 브로커 응답으로 최종 판정한다.
      }

      try {
        const currentPrice = await this.getCurrentPrice({
          market: request.market,
          symbol: marketCode,
        });
        if (typeof currentPrice === 'number' && Number.isFinite(currentPrice) && currentPrice > 0) {
          const notional = sellQty.times(new Big(currentPrice));
          if (notional.lt(UPBIT_MIN_ORDER_NOTIONAL_KRW)) {
            return {
              broker: this.broker,
              market: request.market,
              symbol: request.symbol,
              side: request.side,
              orderType: request.orderType,
              requestedQty: sellQty.toString(),
              requestedPrice: request.price ?? null,
              status: 'SKIPPED',
              dryRun,
              message: `[SKIPPED] 최소 주문금액 미달 (추정 ${notional.toFixed(0)} KRW < 5000 KRW)`,
            };
          }
        }
      } catch {
        // 현재가 조회 실패 시 주문 가능 여부를 API 응답으로 최종 판정한다.
      }

      requestedQtyForResult = sellQty.toString();

      // 시장가 매도: ord_type=market, volume=수량
      params = {
        market: marketCode,
        side: 'ask',
        ord_type: 'market',
        volume: sellQty.toString(),
      };
    }

    const token = createAuthToken(params);

    const res = await fetch(`${BASE_URL}/orders`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(params),
    });

    const text = await res.text();
    let body: UpbitOrderResponse = {};

    try {
      body = JSON.parse(text) as UpbitOrderResponse;
    } catch {
      body = {};
    }

    if (!res.ok) {
      const msg = body.error?.message ?? text;
      const nonActionableOrderError = isNonActionableOrderError(msg);
      return {
        broker: this.broker,
        market: request.market,
        symbol: request.symbol,
        side: request.side,
        orderType: request.orderType,
        requestedQty: requestedQtyForResult,
        requestedPrice: request.price ?? null,
        status: nonActionableOrderError ? 'SKIPPED' : 'FAILED',
        dryRun,
        message: nonActionableOrderError
          ? `[SKIPPED] ${msg}`
          : `Upbit 주문 실패(${res.status}): ${msg}`,
        raw: body,
      };
    }

    const orderId = body.uuid;
    if (!orderId) {
      return {
        broker: this.broker,
        market: request.market,
        symbol: request.symbol,
        side: request.side,
        orderType: request.orderType,
        requestedQty: request.quantity,
        requestedPrice: request.price ?? null,
        status: 'FAILED',
        dryRun,
        message: 'Upbit 주문 응답에 uuid가 없습니다.',
        raw: body,
      };
    }

    return {
      broker: this.broker,
      market: request.market,
      symbol: request.symbol,
      side: request.side,
      orderType: request.orderType,
      requestedQty: requestedQtyForResult,
      requestedPrice: request.price ?? null,
      status: 'SUCCESS',
      dryRun,
      orderId,
      message: 'Upbit 주문 접수 성공',
      raw: body,
    };
  }
}
