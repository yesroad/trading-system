import Big from 'big.js';
import type { ATRStopLossParams, ATRStopLossResult } from '../types.js';

type PositionSide = 'LONG' | 'SHORT';

type ClampStopLossResult = {
  stopLoss: Big;
  stopLossPct: Big;
  clampedByMin: boolean;
  clampedByMax: boolean;
};

function applyStopLossPctClamp(params: {
  entry: Big;
  stopLoss: Big;
  stopLossPct: Big;
  minPct: number;
  maxPct: number;
  side: PositionSide;
}): ClampStopLossResult {
  const { entry, minPct, maxPct, side } = params;
  let { stopLoss, stopLossPct } = params;

  let clampedByMin = false;
  let clampedByMax = false;

  if (stopLossPct.lt(minPct)) {
    stopLossPct = new Big(minPct);
    const distance = entry.times(minPct);
    stopLoss = side === 'LONG' ? entry.minus(distance) : entry.plus(distance);
    clampedByMin = true;
  }

  if (stopLossPct.gt(maxPct)) {
    stopLossPct = new Big(maxPct);
    const distance = entry.times(maxPct);
    stopLoss = side === 'LONG' ? entry.minus(distance) : entry.plus(distance);
    clampedByMax = true;
  }

  return {
    stopLoss,
    stopLossPct,
    clampedByMin,
    clampedByMax,
  };
}

/**
 * ATR 기반 동적 손절매 계산
 *
 * ATR을 사용하여 시장 변동성에 맞는 손절매 레벨을 계산합니다.
 * 기본 배수는 2.0이며, 최소/최대 퍼센트로 제한됩니다.
 *
 * @param params - ATR 손절매 파라미터
 * @returns ATR 손절매 결과
 *
 * @example
 * ```typescript
 * const atr = calculateATR(candles, 14);
 * const stopLoss = calculateATRStopLoss({
 *   entry: new Big(93000),
 *   atr: atr.atr,
 *   multiplier: 2.0,  // ATR의 2배
 *   minPct: 0.005,    // 최소 0.5%
 *   maxPct: 0.05,     // 최대 5%
 * });
 *
 * console.log(`손절가: ${stopLoss.stopLoss.toString()}`);
 * console.log(`손절 거리: ${stopLoss.stopLossPct.times(100).toFixed(2)}%`);
 * ```
 */
export function calculateATRStopLoss(params: ATRStopLossParams): ATRStopLossResult {
  const {
    entry,
    atr,
    multiplier = 2.0,
    minPct = 0.005, // 0.5%
    maxPct = 0.05, // 5.0%
  } = params;

  // ATR * 배수로 손절 거리 계산
  const atrDistance = atr.times(multiplier);

  // 손절가 계산 (롱 포지션 기준: entry - distance)
  let stopLoss = entry.minus(atrDistance);

  // 퍼센트 거리 계산
  const stopLossPct = atrDistance.div(entry);
  const clamped = applyStopLossPctClamp({
    entry,
    stopLoss,
    stopLossPct,
    minPct,
    maxPct,
    side: 'LONG',
  });
  stopLoss = clamped.stopLoss;

  return {
    stopLoss,
    stopLossDistance: entry.minus(stopLoss),
    stopLossPct: clamped.stopLossPct,
    atrMultiplier: multiplier,
    clampedByMin: clamped.clampedByMin,
    clampedByMax: clamped.clampedByMax,
  };
}

/**
 * 여러 ATR 배수로 손절매 계산 (백테스팅용)
 *
 * @param entry - 진입가
 * @param atr - ATR 값
 * @param multipliers - 테스트할 배수 배열 (기본값: [1.5, 2.0, 2.5, 3.0])
 * @returns 각 배수별 손절매 결과 배열
 *
 * @example
 * ```typescript
 * const results = calculateMultipleATRStopLoss(
 *   new Big(93000),
 *   atr.atr,
 *   [1.5, 2.0, 2.5, 3.0]
 * );
 *
 * results.forEach(r => {
 *   console.log(`${r.atrMultiplier}x ATR: ${r.stopLoss.toString()} (${r.stopLossPct.times(100).toFixed(2)}%)`);
 * });
 * ```
 */
export function calculateMultipleATRStopLoss(
  entry: Big,
  atr: Big,
  multipliers = [1.5, 2.0, 2.5, 3.0],
): ATRStopLossResult[] {
  return multipliers.map((mult) =>
    calculateATRStopLoss({
      entry,
      atr,
      multiplier: mult,
    }),
  );
}

/**
 * 숏 포지션용 ATR 손절매 계산
 *
 * @param params - ATR 손절매 파라미터
 * @returns ATR 손절매 결과 (숏 포지션용)
 *
 * @example
 * ```typescript
 * const stopLoss = calculateATRStopLossShort({
 *   entry: new Big(93000),
 *   atr: atr.atr,
 *   multiplier: 2.0,
 * });
 * ```
 */
export function calculateATRStopLossShort(params: ATRStopLossParams): ATRStopLossResult {
  const { entry, atr, multiplier = 2.0, minPct = 0.005, maxPct = 0.05 } = params;

  // ATR * 배수로 손절 거리 계산
  const atrDistance = atr.times(multiplier);

  // 손절가 계산 (숏 포지션: entry + distance)
  let stopLoss = entry.plus(atrDistance);

  // 퍼센트 거리 계산
  const stopLossPct = atrDistance.div(entry);
  const clamped = applyStopLossPctClamp({
    entry,
    stopLoss,
    stopLossPct,
    minPct,
    maxPct,
    side: 'SHORT',
  });
  stopLoss = clamped.stopLoss;

  return {
    stopLoss,
    stopLossDistance: stopLoss.minus(entry),
    stopLossPct: clamped.stopLossPct,
    atrMultiplier: multiplier,
    clampedByMin: clamped.clampedByMin,
    clampedByMax: clamped.clampedByMax,
  };
}
