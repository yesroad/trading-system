import Big from 'big.js';
import { createLogger, nowIso, serializeError } from '@workspace/shared-utils';
import { getSupabase } from '@workspace/db-client';
import type { KISClient } from '../brokers/kis/client.js';
import type { UpbitClient } from '../brokers/upbit/client.js';
import type { OrderRequest, OrderResult } from '../brokers/types.js';
import type { ExecuteOrderParams, OrderExecutionResult } from './types.js';

const logger = createLogger('order-executor');

type InsertError = {
  code?: string;
  message?: string;
};

type TradeCostInfo = {
  feeAmount: string;
  taxAmount: string;
  source: 'BROKER' | 'UNAVAILABLE';
};

type PositionBasePayload = {
  broker: string;
  market: string;
  symbol: string;
  qty: string;
  avg_price: string;
};

function isMissingCostColumnsError(error: InsertError | null): boolean {
  if (!error) return false;
  if (error.code === 'PGRST204' || error.code === '42703') return true;
  const message = error.message ?? '';
  return message.includes('fee_amount') || message.includes('tax_amount');
}

function isMissingColumnError(error: InsertError | null, column: string): boolean {
  if (!error) return false;
  const message = error.message ?? '';
  const isMissingColumnCode = error.code === 'PGRST204' || error.code === '42703';
  return (
    message.includes(column) &&
    (isMissingColumnCode || message.includes('schema cache') || message.includes('column'))
  );
}

function isMissingPositionTimestampColumnError(error: InsertError | null): boolean {
  return isMissingColumnError(error, 'created_at') || isMissingColumnError(error, 'updated_at');
}

async function updatePositionWithOptionalUpdatedAt(params: {
  supabase: ReturnType<typeof getSupabase>;
  broker: string;
  market: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  updateData: {
    qty: string;
    avg_price: string;
  };
}): Promise<void> {
  const { supabase, broker, market, symbol, side, updateData } = params;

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
    logger.warn('positions updated_at 컬럼 없음 - updated_at 제외 재시도', {
      symbol,
      broker,
      market,
      side,
      error: error.message,
    });

    const retry = await supabase
      .from('positions')
      .update(updateData)
      .eq('broker', broker)
      .eq('market', market)
      .eq('symbol', symbol);

    error = retry.error;
  }

  if (error) {
    throw new Error(`포지션 업데이트 실패(${side}): ${error.message}`);
  }
}

async function insertPositionWithOptionalTimestamps(params: {
  supabase: ReturnType<typeof getSupabase>;
  payload: PositionBasePayload;
  side: 'BUY' | 'SELL';
}): Promise<void> {
  const { supabase, payload, side } = params;
  const attempts: Array<{
    name:
      | 'with_created_at_updated_at'
      | 'with_created_at_only'
      | 'with_updated_at_only'
      | 'without_timestamps';
    data: PositionBasePayload & {
      created_at?: string;
      updated_at?: string;
    };
  }> = [
    {
      name: 'with_created_at_updated_at',
      data: { ...payload, created_at: nowIso(), updated_at: nowIso() },
    },
    {
      name: 'with_created_at_only',
      data: { ...payload, created_at: nowIso() },
    },
    {
      name: 'with_updated_at_only',
      data: { ...payload, updated_at: nowIso() },
    },
    {
      name: 'without_timestamps',
      data: payload,
    },
  ];

  let lastError: InsertError | null = null;

  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    const { error } = await supabase.from('positions').insert(attempt.data);
    if (!error) {
      return;
    }

    lastError = error;
    const hasNextAttempt = index < attempts.length - 1;
    if (!hasNextAttempt || !isMissingPositionTimestampColumnError(error)) {
      break;
    }

    logger.warn('positions 타임스탬프 컬럼 불일치 - 대체 payload 재시도', {
      symbol: payload.symbol,
      broker: payload.broker,
      market: payload.market,
      side,
      failedAttempt: attempt.name,
      nextAttempt: attempts[index + 1]?.name,
      error: error.message,
    });
  }

  throw new Error(`포지션 생성 실패(BUY): ${lastError?.message ?? 'unknown error'}`);
}

function toAmountString(value: string | undefined): string {
  if (!value || value.trim().length === 0) return '0';

  try {
    const parsed = new Big(value);
    return parsed.gt(0) ? parsed.toString() : '0';
  } catch {
    return '0';
  }
}

function toPositiveBig(value: unknown): Big {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const parsed = new Big(value);
    return parsed.gt(0) ? parsed : new Big(0);
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      const parsed = new Big(value.trim());
      return parsed.gt(0) ? parsed : new Big(0);
    } catch {
      return new Big(0);
    }
  }

  return new Big(0);
}

function resolveTradeCosts(orderResult: OrderResult): TradeCostInfo {
  return {
    feeAmount: toAmountString(orderResult.feeAmount),
    taxAmount: toAmountString(orderResult.taxAmount),
    source: orderResult.costSource ?? 'UNAVAILABLE',
  };
}

function emptyTradeCosts(): TradeCostInfo {
  return {
    feeAmount: '0',
    taxAmount: '0',
    source: 'UNAVAILABLE',
  };
}

async function syncPositionOnFilledTrade(params: {
  symbol: string;
  broker: string;
  market: string;
  side: 'BUY' | 'SELL';
  qty: string;
  price: string;
}): Promise<void> {
  const supabase = getSupabase();
  const qty = toPositiveBig(params.qty);
  const price = toPositiveBig(params.price);

  if (qty.lte(0)) {
    logger.warn('포지션 동기화 스킵: 체결 수량이 유효하지 않음', {
      symbol: params.symbol,
      broker: params.broker,
      market: params.market,
      side: params.side,
      qty: params.qty,
      price: params.price,
    });
    return;
  }

  if (params.side === 'BUY' && price.lte(0)) {
    logger.warn('포지션 동기화 스킵: 체결 수량/가격이 유효하지 않음', {
      symbol: params.symbol,
      broker: params.broker,
      market: params.market,
      side: params.side,
      qty: params.qty,
      price: params.price,
    });
    return;
  }

  const { data: existing, error: fetchError } = await supabase
    .from('positions')
    .select('qty,avg_price')
    .eq('broker', params.broker)
    .eq('market', params.market)
    .eq('symbol', params.symbol)
    .maybeSingle();

  if (fetchError) {
    throw new Error(`포지션 조회 실패: ${fetchError.message}`);
  }

  const currentQty = toPositiveBig(existing?.qty);
  const currentAvgPrice = toPositiveBig(existing?.avg_price);

  if (params.side === 'BUY') {
    const nextQty = currentQty.plus(qty);
    const currentCost = currentQty.times(currentAvgPrice);
    const buyCost = qty.times(price);
    const nextAvgPrice = nextQty.gt(0) ? currentCost.plus(buyCost).div(nextQty) : new Big(0);

    if (existing) {
      await updatePositionWithOptionalUpdatedAt({
        supabase,
        broker: params.broker,
        market: params.market,
        symbol: params.symbol,
        side: 'BUY',
        updateData: {
          qty: nextQty.toString(),
          avg_price: nextAvgPrice.toString(),
        },
      });
    } else {
      await insertPositionWithOptionalTimestamps({
        supabase,
        side: 'BUY',
        payload: {
          broker: params.broker,
          market: params.market,
          symbol: params.symbol,
          qty: nextQty.toString(),
          avg_price: nextAvgPrice.toString(),
        },
      });

      const payload = {
        broker: params.broker,
        market: params.market,
        symbol: params.symbol,
        qty: nextQty.toString(),
        avg_price: nextAvgPrice.toString(),
      };

      logger.debug('포지션 생성 완료', payload);
    }

    return;
  }

  if (!existing) {
    logger.warn('SELL 체결 포지션 동기화 스킵: 기존 포지션 없음', {
      symbol: params.symbol,
      broker: params.broker,
      market: params.market,
      qty: qty.toString(),
    });
    return;
  }

  const nextQty = currentQty.minus(qty);

  if (nextQty.lte(0)) {
    await updatePositionWithOptionalUpdatedAt({
      supabase,
      broker: params.broker,
      market: params.market,
      symbol: params.symbol,
      side: 'SELL',
      updateData: {
        qty: '0',
        avg_price: currentAvgPrice.toString(),
      },
    });

    return;
  }

  await updatePositionWithOptionalUpdatedAt({
    supabase,
    broker: params.broker,
    market: params.market,
    symbol: params.symbol,
    side: 'SELL',
    updateData: {
      qty: nextQty.toString(),
      avg_price: currentAvgPrice.toString(),
    },
  });
}

/**
 * 주문 실행
 *
 * 브로커 클라이언트를 사용하여 실제 주문을 실행하고 결과를 trades 테이블에 저장합니다.
 */
export async function executeOrder(
  params: ExecuteOrderParams,
  clients: {
    KIS: KISClient;
    UPBIT: UpbitClient;
  },
): Promise<OrderExecutionResult> {
  const {
    symbol,
    broker,
    market,
    side,
    qty,
    price,
    orderType = 'market',
    dryRun = false,
    aceLogId,
  } = params;

  logger.info('주문 실행 시작', {
    symbol,
    broker,
    market,
    side,
    qty: qty.toString(),
    price: price?.toString(),
    orderType,
    dryRun,
    aceLogId,
  });

  try {
    // 1. 브로커 클라이언트 선택
    const client = clients[broker];
    if (!client) {
      throw new Error(`지원하지 않는 브로커: ${broker}`);
    }

    // 2. OrderRequest 생성
    const orderRequest: OrderRequest = {
      market,
      symbol,
      side,
      orderType: orderType.toUpperCase() as 'MARKET' | 'LIMIT',
      quantity: qty.toString(),
      price: price?.toString() ?? null,
      dryRun,
      metadata: {
        aceLogId,
      },
    };

    // 3. 주문 실행
    const orderResult: OrderResult = await client.placeOrder(orderRequest);

    logger.info('주문 실행 결과', {
      symbol,
      status: orderResult.status,
      orderId: orderResult.orderId,
      message: orderResult.message,
      dryRun: orderResult.dryRun,
    });

    // 4. trades 테이블에 저장
    let tradeId: string | undefined;

    if (
      orderResult.status === 'SUCCESS' ||
      orderResult.status === 'SKIPPED' ||
      orderResult.dryRun
    ) {
      const executedPrice = orderResult.executedPrice ?? orderResult.requestedPrice ?? '0';
      const costs = resolveTradeCosts(orderResult);

      tradeId = await saveTrade({
        symbol,
        broker,
        market,
        side,
        qty: orderResult.requestedQty,
        price: executedPrice,
        orderId: orderResult.orderId,
        status: orderResult.status === 'SUCCESS' ? 'filled' : 'simulated',
        error: orderResult.status === 'SKIPPED' ? orderResult.message : undefined,
        dryRun: orderResult.dryRun,
        aceLogId,
        feeAmount: costs.feeAmount,
        taxAmount: costs.taxAmount,
        costs,
      });

      logger.info('거래 기록 저장 완료', {
        tradeId,
        symbol,
        feeAmount: costs.feeAmount,
        taxAmount: costs.taxAmount,
        costSource: costs.source,
      });

      if (orderResult.status === 'SUCCESS' && !orderResult.dryRun) {
        await syncPositionOnFilledTrade({
          symbol,
          broker,
          market,
          side,
          qty: orderResult.executedQty ?? orderResult.requestedQty,
          price: executedPrice,
        }).catch((syncError) => {
          logger.error('포지션 동기화 실패', {
            symbol,
            broker,
            market,
            side,
            error: serializeError(syncError),
          });
        });
      }
    } else {
      // 실패한 주문도 기록
      tradeId = await saveTrade({
        symbol,
        broker,
        market,
        side,
        qty: orderResult.requestedQty,
        price: orderResult.requestedPrice ?? '0',
        orderId: orderResult.orderId,
        status: 'failed',
        error: orderResult.message,
        dryRun: orderResult.dryRun,
        aceLogId,
        feeAmount: '0',
        taxAmount: '0',
        costs: emptyTradeCosts(),
      });

      logger.warn('거래 실패 기록 저장', {
        tradeId,
        symbol,
        error: orderResult.message,
      });
    }

    // 5. OrderExecutionResult 반환
    return {
      success: orderResult.status === 'SUCCESS' || orderResult.status === 'SKIPPED',
      skipped: orderResult.status === 'SKIPPED',
      skipReason: orderResult.status === 'SKIPPED' ? orderResult.message : undefined,
      tradeId,
      orderId: orderResult.orderId,
      executedPrice: orderResult.executedPrice ?? orderResult.requestedPrice ?? undefined,
      executedQty:
        orderResult.status === 'SUCCESS'
          ? (orderResult.executedQty ?? orderResult.requestedQty)
          : undefined,
      error: orderResult.status === 'FAILED' ? orderResult.message : undefined,
      dryRun: orderResult.dryRun,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    logger.error('주문 실행 중 에러', {
      symbol,
      broker,
      error: errorMessage,
    });

    // 에러도 기록
    const tradeId = await saveTrade({
      symbol,
      broker,
      market,
      side,
      qty: qty.toString(),
      price: price?.toString() ?? '0',
      status: 'failed',
      error: errorMessage,
      dryRun,
      aceLogId,
      feeAmount: '0',
      taxAmount: '0',
      costs: emptyTradeCosts(),
    });

    return {
      success: false,
      tradeId,
      error: errorMessage,
      dryRun,
    };
  }
}

/**
 * trades 테이블에 거래 기록 저장
 */
async function saveTrade(params: {
  symbol: string;
  broker: string;
  market: string;
  side: string;
  qty: string;
  price: string;
  orderId?: string;
  status: 'filled' | 'failed' | 'simulated';
  error?: string;
  dryRun: boolean;
  aceLogId?: string;
  feeAmount?: string;
  taxAmount?: string;
  costs?: TradeCostInfo;
}): Promise<string> {
  const supabase = getSupabase();

  const basePayload = {
    symbol: params.symbol,
    broker: params.broker,
    market: params.market,
    side: params.side,
    qty: params.qty,
    price: params.price,
    order_id: params.orderId ?? null,
    status: params.status,
    error: params.error ?? null,
    executed_at: nowIso(),
    created_at: nowIso(),
    metadata: {
      dryRun: params.dryRun,
      aceLogId: params.aceLogId,
      costs: params.costs ?? emptyTradeCosts(),
    },
  };

  const payloadWithCosts = {
    ...basePayload,
    fee_amount: params.feeAmount ?? '0',
    tax_amount: params.taxAmount ?? '0',
  };

  let { data, error } = await supabase
    .from('trades')
    .insert(payloadWithCosts)
    .select('id')
    .single();

  if (error && isMissingCostColumnsError(error)) {
    logger.warn('trades 수수료/세금 컬럼 없음 - metadata로 저장', {
      symbol: params.symbol,
      error: error.message,
    });

    const retried = await supabase.from('trades').insert(basePayload).select('id').single();
    data = retried.data;
    error = retried.error;
  }

  if (error) {
    logger.error('거래 기록 저장 실패', {
      symbol: params.symbol,
      error: error.message,
    });
    throw new Error(`거래 기록 저장 실패: ${error.message}`);
  }

  if (!data?.id) {
    throw new Error('거래 ID 조회 실패');
  }

  return data.id;
}
