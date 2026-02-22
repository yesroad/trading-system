import Big from 'big.js';
import { DateTime } from 'luxon';
import { createLogger, envBoolean, envNumber, nowIso } from '@workspace/shared-utils';
import { getSupabase, logRiskEvent } from '@workspace/db-client';
import { getCurrentPositionValue } from './exposure-tracker.js';
import { liquidateAllUpbitPositions, createLiveDeps } from './liquidator.js';
import type { LiquidateOptions } from './liquidator.js';
import type { CircuitBreakerState, DailyPnLResult, Broker, Market } from './types.js';

const logger = createLogger('circuit-breaker');
type AccountCashRow = Record<string, unknown>;
type TradeRow = Record<string, unknown>;
type PositionRow = Record<string, unknown>;
const SYSTEM_GUARD_ID = 1;
const PROCESS_STARTED_AT = DateTime.now().toUTC();
const CIRCUIT_BREAKER_MAX_SNAPSHOT_AGE_MIN =
  envNumber('CIRCUIT_BREAKER_MAX_SNAPSHOT_AGE_MIN', 20) ?? 20;
const CIRCUIT_BREAKER_STARTUP_GRACE_SEC =
  envNumber('CIRCUIT_BREAKER_STARTUP_GRACE_SEC', 120) ?? 120;

/**
 * 서킷 브레이커 설정
 */
const CIRCUIT_BREAKER_CONFIG = {
  /** 일일 최대 손실 퍼센트 (-5%) */
  MAX_DAILY_LOSS_PCT: -0.05,
  /** 쿨다운 시간 (분) */
  COOLDOWN_MINUTES: 60,
};

type CircuitBreakerCheckParams = {
  broker: Broker;
  market?: Market;
};

type SnapshotAgeResult = {
  stale: boolean;
  reasons: string[];
  maxAgeMinutes: number | null;
};

function resolveAccountCashMarkets(params: CircuitBreakerCheckParams): string[] {
  const { broker, market } = params;
  if (!market) return [];

  if (broker === 'KIS') {
    if (market === 'KRX') return ['KRX', 'KR'];
    if (market === 'US') return ['US'];
  }

  return [market];
}

function isMissingColumnError(
  error: { code?: string; message?: string } | null,
  column: string,
): boolean {
  if (!error) return false;
  const message = error.message ?? '';
  const isMissingColumnCode = error.code === 'PGRST204' || error.code === '42703';
  return (
    message.includes(column) &&
    (isMissingColumnCode || message.includes('schema cache') || message.includes('column'))
  );
}

function resolveIsoDateTime(row: Record<string, unknown>, keys: string[]): DateTime | null {
  for (const key of keys) {
    const raw = row[key];
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const parsed = DateTime.fromISO(raw);
    if (parsed.isValid) return parsed;
  }
  return null;
}

function resolveCashAmount(row: AccountCashRow | null): Big {
  if (!row) return new Big(0);

  const value = row.cash_available ?? row.total;

  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Big(value);
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      return new Big(value);
    } catch {
      return new Big(0);
    }
  }

  return new Big(0);
}

function parseBigAmount(value: unknown): Big {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Big(value);
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      return new Big(value);
    } catch {
      return new Big(0);
    }
  }

  return new Big(0);
}

function resolveCostFromMetadata(metadata: unknown, key: 'feeAmount' | 'taxAmount'): Big {
  if (typeof metadata !== 'object' || metadata === null) return new Big(0);

  const metadataRecord = metadata as Record<string, unknown>;
  const costs = metadataRecord.costs;
  if (typeof costs !== 'object' || costs === null) return new Big(0);

  return parseBigAmount((costs as Record<string, unknown>)[key]);
}

function resolveTradeCost(row: TradeRow, kind: 'fee' | 'tax'): Big {
  const columnKey = kind === 'fee' ? 'fee_amount' : 'tax_amount';
  const metadataKey = kind === 'fee' ? 'feeAmount' : 'taxAmount';

  const columnAmount = parseBigAmount(row[columnKey]);
  if (columnAmount.gt(0)) {
    return columnAmount;
  }

  return resolveCostFromMetadata(row.metadata, metadataKey);
}

type InventoryState = {
  qty: Big;
  cost: Big;
};

function getInventoryKey(row: TradeRow): string {
  const broker = String(row.broker ?? 'UNKNOWN');
  const market = String(row.market ?? 'UNKNOWN');
  const symbol = String(row.symbol ?? 'UNKNOWN');
  return `${broker}:${market}:${symbol}`;
}

export function calculateRealizedPnLFromTrades(trades: TradeRow[]): {
  realizedPnL: Big;
  unmatchedSellCount: number;
} {
  const inventory = new Map<string, InventoryState>();
  let realizedPnL = new Big(0);
  let unmatchedSellCount = 0;

  for (const trade of trades) {
    const side = String(trade.side ?? '').toUpperCase();
    const quantity = parseBigAmount(trade.qty);
    const unitPrice = parseBigAmount(trade.price);

    if ((side !== 'BUY' && side !== 'SELL') || quantity.lte(0) || unitPrice.lte(0)) {
      continue;
    }

    const key = getInventoryKey(trade);
    const value = quantity.times(unitPrice);
    const feeAmount = resolveTradeCost(trade, 'fee');
    const taxAmount = resolveTradeCost(trade, 'tax');

    if (side === 'BUY') {
      const state = inventory.get(key) ?? { qty: new Big(0), cost: new Big(0) };
      state.qty = state.qty.plus(quantity);
      state.cost = state.cost.plus(value).plus(feeAmount).plus(taxAmount);
      inventory.set(key, state);
      continue;
    }

    const state = inventory.get(key);
    if (!state || state.qty.lte(0) || state.cost.lte(0)) {
      unmatchedSellCount++;
      continue;
    }

    const matchedQty = quantity.lte(state.qty) ? quantity : state.qty;
    if (matchedQty.lte(0)) {
      unmatchedSellCount++;
      continue;
    }

    const matchedRatio = matchedQty.div(quantity);
    const netSellProceeds = value.minus(feeAmount).minus(taxAmount).times(matchedRatio);
    const avgCostPerUnit = state.cost.div(state.qty);
    const matchedCost = avgCostPerUnit.times(matchedQty);

    realizedPnL = realizedPnL.plus(netSellProceeds.minus(matchedCost));

    state.qty = state.qty.minus(matchedQty);
    state.cost = state.cost.minus(matchedCost);

    if (state.qty.lte(0) || state.cost.lte(0)) {
      inventory.delete(key);
    } else {
      inventory.set(key, state);
    }

    if (quantity.gt(matchedQty)) {
      unmatchedSellCount++;
    }
  }

  return { realizedPnL, unmatchedSellCount };
}

/**
 * 일일 실현 손익 계산
 *
 * 오늘 체결된 거래들의 실현 손익을 계산합니다.
 *
 * @param broker - 브로커 (선택)
 * @returns 실현 손익
 */
async function calculateRealizedPnL(params: CircuitBreakerCheckParams): Promise<Big> {
  const supabase = getSupabase();
  const { broker, market } = params;

  // 오늘 00:00 UTC
  const todayStart = DateTime.now().toUTC().startOf('day').toISO();

  if (!todayStart) {
    throw new Error('날짜 변환 실패');
  }

  let query = supabase
    .from('trades')
    .select('*')
    .gte('executed_at', todayStart)
    .eq('status', 'filled')
    .eq('broker', broker)
    .order('executed_at', { ascending: true })
    .order('id', { ascending: true });

  if (market) {
    query = query.eq('market', market);
  }

  const { data, error } = await query;

  if (error) {
    logger.error('거래 내역 조회 실패', { error });
    throw new Error(`거래 내역 조회 실패: ${error.message}`);
  }

  const tradeRows = (data ?? []) as TradeRow[];
  const { realizedPnL, unmatchedSellCount } = calculateRealizedPnLFromTrades(tradeRows);

  if (unmatchedSellCount > 0) {
    logger.warn('기초 보유분 원가 미확정으로 일부 SELL 실현손익 제외', {
      broker,
      market,
      unmatchedSellCount,
    });
  }

  return realizedPnL;
}

/**
 * 미실현 손익 계산
 *
 * 현재 보유 중인 포지션의 미실현 손익을 계산합니다.
 *
 * @param broker - 브로커 (선택)
 * @returns 미실현 손익
 */
async function loadOpenPositions(params: CircuitBreakerCheckParams): Promise<PositionRow[]> {
  const supabase = getSupabase();
  const { broker, market } = params;

  let query = supabase
    .from('positions')
    .select('symbol, market, qty, avg_price, updated_at')
    .gt('qty', 0)
    .eq('broker', broker);

  if (market) {
    query = query.eq('market', market);
  }

  const { data, error: initialError } = await query;
  let error = initialError;
  let rows = (data ?? []) as PositionRow[];

  if (error && isMissingColumnError(error, 'updated_at')) {
    let fallbackQuery = supabase
      .from('positions')
      .select('symbol, market, qty, avg_price')
      .gt('qty', 0)
      .eq('broker', broker);
    if (market) {
      fallbackQuery = fallbackQuery.eq('market', market);
    }

    const fallbackRes = await fallbackQuery;
    rows = (fallbackRes.data ?? []) as PositionRow[];
    error = fallbackRes.error;
  }

  if (error) {
    logger.error('포지션 조회 실패', { broker, market, error });
    throw new Error(`포지션 조회 실패: ${error.message}`);
  }

  return rows;
}

async function calculateUnrealizedPnLDetails(params: CircuitBreakerCheckParams): Promise<{
  unrealizedPnL: Big;
  positionValue: Big;
  snapshotAge: SnapshotAgeResult;
}> {
  const { broker, market } = params;
  const positions = await loadOpenPositions(params);

  if (positions.length === 0) {
    return {
      unrealizedPnL: new Big(0),
      positionValue: new Big(0),
      snapshotAge: { stale: false, reasons: [], maxAgeMinutes: null },
    };
  }

  let totalUnrealizedPnL = new Big(0);
  let totalPositionValue = new Big(0);

  let oldestUpdatedAt: DateTime | null = null;
  for (const row of positions) {
    const updatedAt = resolveIsoDateTime(row, ['updated_at']);
    if (!updatedAt) continue;
    if (!oldestUpdatedAt || updatedAt < oldestUpdatedAt) {
      oldestUpdatedAt = updatedAt;
    }
  }

  for (const position of positions) {
    const symbol = String(position.symbol ?? '');
    const positionMarket = String(position.market ?? '') as Market;
    if (!symbol || !positionMarket) continue;

    const currentValue = await getCurrentPositionValue({
      broker,
      market: positionMarket,
      symbol,
    });

    const qty = parseBigAmount(position.qty);
    const avgPrice = parseBigAmount(position.avg_price);
    const costBasis = qty.times(avgPrice);

    const unrealizedPnL = currentValue.minus(costBasis);
    totalUnrealizedPnL = totalUnrealizedPnL.plus(unrealizedPnL);
    totalPositionValue = totalPositionValue.plus(currentValue);

    logger.debug('포지션 미실현 손익 계산', {
      broker,
      market: positionMarket,
      symbol,
      qty: qty.toString(),
      avgPrice: avgPrice.toString(),
      currentValue: currentValue.toString(),
      costBasis: costBasis.toString(),
      unrealizedPnL: unrealizedPnL.toString(),
    });
  }

  let positionSnapshotAge: SnapshotAgeResult = { stale: false, reasons: [], maxAgeMinutes: null };
  if (oldestUpdatedAt) {
    const ageMinutes = DateTime.now().diff(oldestUpdatedAt, 'minutes').minutes;
    positionSnapshotAge = {
      stale: ageMinutes > CIRCUIT_BREAKER_MAX_SNAPSHOT_AGE_MIN,
      reasons:
        ageMinutes > CIRCUIT_BREAKER_MAX_SNAPSHOT_AGE_MIN
          ? [
              `positions snapshot stale (${ageMinutes.toFixed(1)}m > ${CIRCUIT_BREAKER_MAX_SNAPSHOT_AGE_MIN}m)`,
            ]
          : [],
      maxAgeMinutes: ageMinutes,
    };
  }

  logger.info('총 미실현 손익 계산 완료', {
    broker,
    market,
    totalUnrealizedPnL: totalUnrealizedPnL.toString(),
    totalPositionValue: totalPositionValue.toString(),
    positionSnapshotAgeMinutes: positionSnapshotAge.maxAgeMinutes,
  });

  return {
    unrealizedPnL: totalUnrealizedPnL,
    positionValue: totalPositionValue,
    snapshotAge: positionSnapshotAge,
  };
}

/**
 * 일일 P&L 계산
 *
 * 실현 손익 + 미실현 손익을 계산합니다.
 *
 * @param params - 브로커/시장 범위
 * @returns 일일 P&L 결과
 */
async function loadAccountCashSnapshot(params: CircuitBreakerCheckParams): Promise<{
  cashTotal: Big;
  snapshotAge: SnapshotAgeResult;
  rowCount: number;
}> {
  const supabase = getSupabase();
  const { broker } = params;
  const markets = resolveAccountCashMarkets(params);

  let query = supabase.from('account_cash').select('*').eq('broker', broker);
  if (markets.length === 1) {
    query = query.eq('market', markets[0]);
  } else if (markets.length > 1) {
    query = query.in('market', markets);
  }

  const { data, error } = await query;
  if (error) {
    logger.error('계좌 현금 조회 실패', { broker, markets, error });
    throw new Error(`계좌 현금 조회 실패: ${error.message}`);
  }

  const rows = (data ?? []) as AccountCashRow[];
  if (rows.length === 0) {
    return {
      cashTotal: new Big(0),
      snapshotAge: {
        stale: true,
        reasons: ['account_cash snapshot missing'],
        maxAgeMinutes: null,
      },
      rowCount: 0,
    };
  }

  let cashTotal = new Big(0);
  let oldestAsOf: DateTime | null = null;
  for (const row of rows) {
    cashTotal = cashTotal.plus(resolveCashAmount(row));
    const asOf = resolveIsoDateTime(row, ['as_of', 'updated_at', 'created_at']);
    if (!asOf) continue;
    if (!oldestAsOf || asOf < oldestAsOf) {
      oldestAsOf = asOf;
    }
  }

  if (!oldestAsOf) {
    return {
      cashTotal,
      snapshotAge: {
        stale: false,
        reasons: [],
        maxAgeMinutes: null,
      },
      rowCount: rows.length,
    };
  }

  const maxAgeMinutes = DateTime.now().diff(oldestAsOf, 'minutes').minutes;
  return {
    cashTotal,
    snapshotAge: {
      stale: maxAgeMinutes > CIRCUIT_BREAKER_MAX_SNAPSHOT_AGE_MIN,
      reasons:
        maxAgeMinutes > CIRCUIT_BREAKER_MAX_SNAPSHOT_AGE_MIN
          ? [
              `account_cash snapshot stale (${maxAgeMinutes.toFixed(1)}m > ${CIRCUIT_BREAKER_MAX_SNAPSHOT_AGE_MIN}m)`,
            ]
          : [],
      maxAgeMinutes,
    },
    rowCount: rows.length,
  };
}

export async function calculateDailyPnL(
  params: CircuitBreakerCheckParams,
): Promise<DailyPnLResult> {
  const { broker, market } = params;
  logger.info('일일 P&L 계산 시작', { broker, market });

  const [realizedPnL, unrealized, cashSnapshot] = await Promise.all([
    calculateRealizedPnL(params),
    calculateUnrealizedPnLDetails(params),
    loadAccountCashSnapshot(params),
  ]);

  const totalPnL = realizedPnL.plus(unrealized.unrealizedPnL);
  const accountSize = cashSnapshot.cashTotal.plus(unrealized.positionValue);

  const snapshotStaleReasons = [
    ...cashSnapshot.snapshotAge.reasons,
    ...unrealized.snapshotAge.reasons,
  ];
  if (accountSize.lte(0)) {
    snapshotStaleReasons.push('account size <= 0');
  }
  const snapshotStale = snapshotStaleReasons.length > 0;

  const safeAccountSize = accountSize.gt(0) ? accountSize : new Big(1);
  const totalPnLPct = totalPnL.div(safeAccountSize);

  logger.info('일일 P&L 계산 완료', {
    broker,
    market,
    realizedPnL: realizedPnL.toString(),
    unrealizedPnL: unrealized.unrealizedPnL.toString(),
    cashTotal: cashSnapshot.cashTotal.toString(),
    positionValue: unrealized.positionValue.toString(),
    accountSize: accountSize.toString(),
    totalPnL: totalPnL.toString(),
    totalPnLPct: totalPnLPct.times(100).toFixed(2) + '%',
    snapshotStale,
    snapshotStaleReasons,
    accountCashRows: cashSnapshot.rowCount,
    accountCashMaxAgeMinutes: cashSnapshot.snapshotAge.maxAgeMinutes,
    positionMaxAgeMinutes: unrealized.snapshotAge.maxAgeMinutes,
  });

  return {
    realizedPnL,
    unrealizedPnL: unrealized.unrealizedPnL,
    positionValue: unrealized.positionValue,
    accountSize,
    totalPnL,
    totalPnLPct,
    snapshotStale,
    snapshotStaleReasons,
    calculatedAt: nowIso(),
  };
}

/**
 * 거래 중지 설정
 *
 * system_guard 테이블의 trading_enabled를 false로 설정합니다.
 */
async function haltTrading(): Promise<void> {
  const supabase = getSupabase();

  const { error } = await supabase
    .from('system_guard')
    .update({ trading_enabled: false })
    .eq('id', SYSTEM_GUARD_ID);

  if (error) {
    logger.error('거래 중지 설정 실패', { error });
    throw new Error(`거래 중지 설정 실패: ${error.message}`);
  }

  logger.warn('⚠️  거래 중지됨 (Circuit Breaker)');
}

/**
 * 전체 Upbit 포지션 청산
 *
 * Upbit API에서 실시간 잔고를 조회하여 시장가 매도 주문을 실행합니다.
 * 심볼별 3회 재시도(지수 백오프) 후 실패 시 알림을 발송합니다.
 *
 * @param liquidateOptions - 청산 옵션 (dryRun, liquidatePct)
 */
async function liquidateAllPositions(liquidateOptions?: LiquidateOptions): Promise<void> {
  logger.warn('⚠️  전체 포지션 청산 시작 (Circuit Breaker)');

  const result = await liquidateAllUpbitPositions(createLiveDeps(), liquidateOptions);

  logger.warn('전체 포지션 청산 완료', {
    total: result.total,
    success: result.success,
    failed: result.failed,
    skipped: result.skipped,
    dryRun: result.dryRun,
  });
}

/**
 * 서킷 브레이커 체크
 *
 * 일일 손실이 -5%를 초과하면 서킷 브레이커를 발동합니다.
 * - 거래 중지 (trading_enabled = false)
 * - 전체 포지션 청산
 * - 60분 쿨다운
 *
 * @param params - 브로커/시장 범위
 * @returns 서킷 브레이커 상태
 */
export async function checkCircuitBreaker(
  params: CircuitBreakerCheckParams,
): Promise<CircuitBreakerState> {
  const { broker, market } = params;
  logger.debug('서킷 브레이커 체크 시작', { broker, market });

  const uptimeSec = DateTime.now().toUTC().diff(PROCESS_STARTED_AT, 'seconds').seconds;
  if (uptimeSec < CIRCUIT_BREAKER_STARTUP_GRACE_SEC) {
    logger.info('서킷 브레이커 시작 유예 구간 - 체크 스킵', {
      broker,
      market,
      uptimeSec: Number(uptimeSec.toFixed(1)),
      startupGraceSec: CIRCUIT_BREAKER_STARTUP_GRACE_SEC,
    });
    return {
      triggered: false,
      reason: 'startup_grace',
    };
  }

  // 1. 일일 P&L 계산
  const dailyPnL = await calculateDailyPnL(params);

  if (dailyPnL.snapshotStale) {
    logger.warn('서킷 브레이커 데이터 신선도 미충족 - 발동 보류', {
      broker,
      market,
      snapshotStaleReasons: dailyPnL.snapshotStaleReasons,
    });
    return {
      triggered: false,
      reason: 'snapshot_stale',
      dailyPnL: dailyPnL.totalPnL,
      dailyPnLPct: dailyPnL.totalPnLPct,
    };
  }

  // 2. 한도 체크
  if (dailyPnL.totalPnLPct.lte(CIRCUIT_BREAKER_CONFIG.MAX_DAILY_LOSS_PCT)) {
    logger.error('🚨 서킷 브레이커 발동!', {
      broker,
      market,
      dailyPnL: dailyPnL.totalPnL.toString(),
      dailyPnLPct: dailyPnL.totalPnLPct.times(100).toFixed(2) + '%',
      accountSize: dailyPnL.accountSize.toString(),
      cashTotal: dailyPnL.accountSize.minus(dailyPnL.positionValue).toString(),
      positionValue: dailyPnL.positionValue.toString(),
      limit: CIRCUIT_BREAKER_CONFIG.MAX_DAILY_LOSS_PCT * 100 + '%',
    });

    // 3. 리스크 이벤트 로깅
    await logRiskEvent({
      event_type: 'circuit_breaker',
      violation_details: {
        dailyPnL: dailyPnL.totalPnL.toString(),
        dailyPnLPct: dailyPnL.totalPnLPct.toNumber(),
        accountSize: dailyPnL.accountSize.toString(),
        positionValue: dailyPnL.positionValue.toString(),
        snapshotStale: dailyPnL.snapshotStale,
        snapshotStaleReasons: dailyPnL.snapshotStaleReasons,
        limit: CIRCUIT_BREAKER_CONFIG.MAX_DAILY_LOSS_PCT,
        broker,
        market,
      },
      severity: 'critical',
    });

    // 4. 긴급 조치 (trading_enabled=false → Upbit 실시간 청산)
    await haltTrading();
    if (broker === 'UPBIT') {
      await liquidateAllPositions({
        dryRun: envBoolean('DRY_RUN', true),
        liquidatePct: envNumber('LIQUIDATE_PCT', 1.0) ?? 1.0,
      });
    } else {
      logger.warn('KIS 서킷 브레이커 발동: 자동 청산 미지원, 거래 중지만 수행', {
        broker,
        market,
      });
    }

    // 5. 쿨다운 시간 계산 및 저장
    const cooldownUntil = DateTime.now()
      .plus({ minutes: CIRCUIT_BREAKER_CONFIG.COOLDOWN_MINUTES })
      .toISO();

    if (cooldownUntil) {
      await setCooldown(cooldownUntil);
    }

    return {
      triggered: true,
      reason: '일일 손실 한도 초과',
      dailyPnL: dailyPnL.totalPnL,
      dailyPnLPct: dailyPnL.totalPnLPct,
      cooldownUntil: cooldownUntil || undefined,
    };
  }

  logger.debug('서킷 브레이커 정상', {
    broker,
    market,
    dailyPnLPct: dailyPnL.totalPnLPct.times(100).toFixed(2) + '%',
    accountSize: dailyPnL.accountSize.toString(),
    cashTotal: dailyPnL.accountSize.minus(dailyPnL.positionValue).toString(),
    positionValue: dailyPnL.positionValue.toString(),
  });

  return {
    triggered: false,
    reason: '정상',
    dailyPnL: dailyPnL.totalPnL,
    dailyPnLPct: dailyPnL.totalPnLPct,
  };
}

/**
 * 서킷 브레이커 쿨다운 상태 저장
 *
 * system_guard에 쿨다운 종료 시각을 저장합니다.
 *
 * @param cooldownUntil - 쿨다운 종료 시각 (ISO string)
 */
async function setCooldown(cooldownUntil: string): Promise<void> {
  const supabase = getSupabase();

  const { data: guardRow, error: readError } = await supabase
    .from('system_guard')
    .select('*')
    .eq('id', SYSTEM_GUARD_ID)
    .maybeSingle();

  if (readError) {
    logger.error('쿨다운 상태 조회 실패', { error: readError });
    return;
  }

  if (!guardRow || typeof guardRow !== 'object') {
    logger.warn('쿨다운 상태 저장 스킵: system_guard row 없음', { id: SYSTEM_GUARD_ID });
    return;
  }

  const guardRecord = guardRow as Record<string, unknown>;
  const patch: Record<string, unknown> = {
    updated_at: nowIso(),
  };

  if (Object.prototype.hasOwnProperty.call(guardRecord, 'cooldown_until')) {
    patch.cooldown_until = cooldownUntil;
  }
  if (Object.prototype.hasOwnProperty.call(guardRecord, 'circuit_breaker_cooldown_until')) {
    patch.circuit_breaker_cooldown_until = cooldownUntil;
  }

  if (patch.cooldown_until === undefined && patch.circuit_breaker_cooldown_until === undefined) {
    logger.warn('쿨다운 상태 저장 스킵: 지원되는 cooldown 컬럼 없음');
    return;
  }

  const { error } = await supabase.from('system_guard').update(patch).eq('id', SYSTEM_GUARD_ID);

  if (error) {
    logger.error('쿨다운 상태 저장 실패', { error, cooldownUntil });
    // 에러가 발생해도 계속 진행 (쿨다운 저장은 optional)
  } else {
    logger.info('쿨다운 상태 저장 완료', { cooldownUntil });
  }
}

/**
 * 서킷 브레이커 쿨다운 체크
 *
 * system_guard에서 쿨다운 상태를 확인합니다.
 * 쿨다운 중이면 거래가 제한됩니다.
 *
 * @returns 쿨다운 중 여부
 */
export async function isInCooldown(): Promise<boolean> {
  const supabase = getSupabase();

  // system_guard 테이블에서 쿨다운 시각 조회
  const { data, error } = await supabase
    .from('system_guard')
    .select('*')
    .eq('id', SYSTEM_GUARD_ID)
    .maybeSingle();

  if (error) {
    logger.error('쿨다운 상태 조회 실패', { error });
    // 에러 시 안전하게 false 반환 (쿨다운 아님)
    return false;
  }

  if (!data || typeof data !== 'object') {
    // 쿨다운 시각이 설정되지 않음
    return false;
  }

  const row = data as Record<string, unknown>;
  const cooldownRaw =
    (typeof row.cooldown_until === 'string' && row.cooldown_until) ||
    (typeof row.circuit_breaker_cooldown_until === 'string' &&
      row.circuit_breaker_cooldown_until) ||
    null;

  if (!cooldownRaw) {
    return false;
  }

  const cooldownUntil = DateTime.fromISO(cooldownRaw);
  const now = DateTime.now();

  const inCooldown = now < cooldownUntil;

  if (inCooldown) {
    const remainingMinutes = cooldownUntil.diff(now, 'minutes').minutes;
    logger.info('Circuit Breaker 쿨다운 중', {
      cooldownUntil: cooldownUntil.toISO(),
      remainingMinutes: remainingMinutes.toFixed(1),
    });
  }

  return inCooldown;
}
