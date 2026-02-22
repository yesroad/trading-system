import Big from 'big.js';
import { createLogger } from '@workspace/shared-utils';
import type {
  SignalFailureCode,
  SignalPrices,
  SignalValidation,
  SignalValidationFailureDetail,
  TechnicalSnapshot,
} from './types.js';

const logger = createLogger('signal-validator');

/**
 * 신호 검증 설정
 */
const VALIDATION_CONFIG = {
  /** 최소 신뢰도 */
  MIN_CONFIDENCE: 0.4,
  /** 최소 R/R 비율 */
  MIN_RISK_REWARD_RATIO: 1.5,
  /** 최소 손절 퍼센트 */
  MIN_STOP_LOSS_PCT: 0.005, // 0.5%
  /** 최대 손절 퍼센트 */
  MAX_STOP_LOSS_PCT: 0.05, // 5%
};

function pushFailure(params: {
  failures: SignalValidationFailureDetail[];
  code: SignalFailureCode;
  message: string;
  meta?: Record<string, unknown>;
}): void {
  params.failures.push({
    code: params.code,
    message: params.message,
    meta: params.meta,
  });
}

function toValidationResult(params: {
  failures: SignalValidationFailureDetail[];
  riskRewardRatio: Big | null;
  stopLossPct: Big | null;
}): SignalValidation {
  return {
    valid: params.failures.length === 0,
    violations: params.failures.map((failure) => failure.message),
    riskRewardRatio: params.riskRewardRatio,
    stopLossPct: params.stopLossPct,
    failureCodes: params.failures.map((failure) => failure.code),
    failureDetails: params.failures,
  };
}

/**
 * 신호 가격 검증
 *
 * 진입가, 목표가, 손절가가 유효한 범위 내에 있는지 검증합니다.
 *
 * @param prices - 신호 가격 정보
 * @param direction - 매매 방향
 * @returns 검증 결과
 */
export function validateSignalPrices(
  prices: SignalPrices,
  direction: 'BUY' | 'SELL'
): SignalValidation {
  const failures: SignalValidationFailureDetail[] = [];
  const { entry, target, stopLoss } = prices;

  logger.debug('신호 가격 검증 시작', {
    direction,
    entry: entry.toString(),
    target: target.toString(),
    stopLoss: stopLoss.toString(),
  });

  // 1. 가격이 모두 양수인지 확인
  if (entry.lte(0)) {
    pushFailure({
      failures,
      code: 'PRICE_INVALID',
      message: '진입가는 0보다 커야 합니다',
      meta: { field: 'entry', value: entry.toString() },
    });
  }
  if (target.lte(0)) {
    pushFailure({
      failures,
      code: 'PRICE_INVALID',
      message: '목표가는 0보다 커야 합니다',
      meta: { field: 'target', value: target.toString() },
    });
  }
  if (stopLoss.lte(0)) {
    pushFailure({
      failures,
      code: 'PRICE_INVALID',
      message: '손절가는 0보다 커야 합니다',
      meta: { field: 'stopLoss', value: stopLoss.toString() },
    });
  }

  if (failures.length > 0) {
    return toValidationResult({
      failures,
      riskRewardRatio: null,
      stopLossPct: null,
    });
  }

  // 2. 방향에 따른 가격 관계 검증
  if (direction === 'BUY') {
    // 매수: 손절가 < 진입가 < 목표가
    if (stopLoss.gte(entry)) {
      pushFailure({
        failures,
        code: 'DIRECTION_PRICE_RELATION_INVALID',
        message: `매수 신호: 손절가(${stopLoss.toString()})는 진입가(${entry.toString()})보다 낮아야 합니다`,
        meta: { direction, entry: entry.toString(), stopLoss: stopLoss.toString() },
      });
    }
    if (target.lte(entry)) {
      pushFailure({
        failures,
        code: 'DIRECTION_PRICE_RELATION_INVALID',
        message: `매수 신호: 목표가(${target.toString()})는 진입가(${entry.toString()})보다 높아야 합니다`,
        meta: { direction, entry: entry.toString(), target: target.toString() },
      });
    }
  } else {
    // 매도: 손절가 > 진입가 > 목표가
    if (stopLoss.lte(entry)) {
      pushFailure({
        failures,
        code: 'DIRECTION_PRICE_RELATION_INVALID',
        message: `매도 신호: 손절가(${stopLoss.toString()})는 진입가(${entry.toString()})보다 높아야 합니다`,
        meta: { direction, entry: entry.toString(), stopLoss: stopLoss.toString() },
      });
    }
    if (target.gte(entry)) {
      pushFailure({
        failures,
        code: 'DIRECTION_PRICE_RELATION_INVALID',
        message: `매도 신호: 목표가(${target.toString()})는 진입가(${entry.toString()})보다 낮아야 합니다`,
        meta: { direction, entry: entry.toString(), target: target.toString() },
      });
    }
  }

  if (failures.length > 0) {
    return toValidationResult({
      failures,
      riskRewardRatio: null,
      stopLossPct: null,
    });
  }

  // 3. 손절 퍼센트 계산 및 범위 검증
  const stopLossDistance = entry.minus(stopLoss).abs();
  const stopLossPct = stopLossDistance.div(entry);

  if (stopLossPct.lt(VALIDATION_CONFIG.MIN_STOP_LOSS_PCT)) {
    pushFailure({
      failures,
      code: 'STOP_TOO_TIGHT',
      message: `손절 폭이 너무 작습니다: ${stopLossPct.times(100).toFixed(2)}% (최소 ${VALIDATION_CONFIG.MIN_STOP_LOSS_PCT * 100}%)`,
      meta: {
        stopLossPct: stopLossPct.toFixed(6),
        minStopLossPct: VALIDATION_CONFIG.MIN_STOP_LOSS_PCT,
      },
    });
  }

  if (stopLossPct.gt(VALIDATION_CONFIG.MAX_STOP_LOSS_PCT)) {
    pushFailure({
      failures,
      code: 'STOP_TOO_WIDE',
      message: `손절 폭이 너무 큽니다: ${stopLossPct.times(100).toFixed(2)}% (최대 ${VALIDATION_CONFIG.MAX_STOP_LOSS_PCT * 100}%)`,
      meta: {
        stopLossPct: stopLossPct.toFixed(6),
        maxStopLossPct: VALIDATION_CONFIG.MAX_STOP_LOSS_PCT,
      },
    });
  }

  // 4. R/R 비율 계산 및 검증
  const targetDistance = entry.minus(target).abs();
  const riskRewardRatio = targetDistance.div(stopLossDistance);

  if (riskRewardRatio.lt(VALIDATION_CONFIG.MIN_RISK_REWARD_RATIO)) {
    pushFailure({
      failures,
      code: 'RR_BELOW_MIN',
      message: `R/R 비율이 너무 낮습니다: ${riskRewardRatio.toFixed(2)} (최소 ${VALIDATION_CONFIG.MIN_RISK_REWARD_RATIO})`,
      meta: {
        riskRewardRatio: riskRewardRatio.toFixed(6),
        minRiskRewardRatio: VALIDATION_CONFIG.MIN_RISK_REWARD_RATIO,
      },
    });
  }

  logger.info('신호 가격 검증 완료', {
    direction,
    valid: failures.length === 0,
    stopLossPct: stopLossPct.toFixed(4),
    riskRewardRatio: riskRewardRatio.toFixed(2),
    violationsCount: failures.length,
  });

  return toValidationResult({
    failures,
    riskRewardRatio,
    stopLossPct,
  });
}

/**
 * 신뢰도 검증
 *
 * @param confidence - 신뢰도 (0~1)
 * @returns 검증 통과 여부
 */
export function validateConfidence(confidence: number): {
  valid: boolean;
  violations: string[];
  failureDetails: SignalValidationFailureDetail[];
} {
  const failures: SignalValidationFailureDetail[] = [];

  if (confidence < VALIDATION_CONFIG.MIN_CONFIDENCE) {
    pushFailure({
      failures,
      code: 'CONFIDENCE_BELOW_MIN',
      message: `신뢰도가 너무 낮습니다: ${confidence.toFixed(2)} (최소 ${VALIDATION_CONFIG.MIN_CONFIDENCE})`,
      meta: {
        confidence,
        minConfidence: VALIDATION_CONFIG.MIN_CONFIDENCE,
      },
    });
  }

  if (confidence > 1) {
    pushFailure({
      failures,
      code: 'CONFIDENCE_ABOVE_MAX',
      message: `신뢰도가 범위를 초과합니다: ${confidence.toFixed(2)} (최대 1.0)`,
      meta: {
        confidence,
        maxConfidence: 1,
      },
    });
  }

  logger.debug('신뢰도 검증', {
    confidence,
    valid: failures.length === 0,
  });

  return {
    valid: failures.length === 0,
    violations: failures.map((failure) => failure.message),
    failureDetails: failures,
  };
}

/**
 * 기술적 지표 데이터 충분성 검증
 *
 * @param snapshot - 기술적 지표 스냅샷
 * @returns 검증 결과
 */
export function validateTechnicalData(snapshot: TechnicalSnapshot): {
  valid: boolean;
  violations: string[];
  availableIndicators: string[];
  failureDetails: SignalValidationFailureDetail[];
} {
  const failures: SignalValidationFailureDetail[] = [];
  const availableIndicators: string[] = [];

  // 필수 지표: 최소 3개 이상
  if (snapshot.sma20 !== null) availableIndicators.push('SMA20');
  if (snapshot.ema20 !== null) availableIndicators.push('EMA20');
  if (snapshot.macd !== null) availableIndicators.push('MACD');
  if (snapshot.rsi !== null) availableIndicators.push('RSI');
  if (snapshot.volume !== null) availableIndicators.push('Volume');
  if (snapshot.supportResistance.length > 0) availableIndicators.push('S/R');
  if (snapshot.atr !== null) availableIndicators.push('ATR');

  if (availableIndicators.length < 3) {
    pushFailure({
      failures,
      code: 'INDICATOR_INSUFFICIENT',
      message: `기술적 지표가 부족합니다: ${availableIndicators.length}개 (최소 3개 필요). 사용 가능: ${availableIndicators.join(', ')}`,
      meta: {
        availableIndicators,
        requiredCount: 3,
      },
    });
  }

  // ATR은 필수 (손절가 계산에 사용)
  if (snapshot.atr === null) {
    pushFailure({
      failures,
      code: 'ATR_MISSING',
      message: 'ATR 데이터가 필요합니다 (손절가 계산용)',
      meta: {
        atr: null,
      },
    });
  }

  logger.debug('기술적 지표 검증', {
    valid: failures.length === 0,
    availableIndicators,
    violationsCount: failures.length,
  });

  return {
    valid: failures.length === 0,
    violations: failures.map((failure) => failure.message),
    availableIndicators,
    failureDetails: failures,
  };
}

/**
 * 종합 신호 검증
 *
 * 신호의 모든 요소를 검증합니다.
 *
 * @param params - 검증 파라미터
 * @returns 종합 검증 결과
 */
export function validateSignal(params: {
  prices: SignalPrices;
  confidence: number;
  direction: 'BUY' | 'SELL';
  technicalSnapshot: TechnicalSnapshot;
}): SignalValidation {
  logger.info('종합 신호 검증 시작', {
    direction: params.direction,
    confidence: params.confidence,
  });

  const allFailures: SignalValidationFailureDetail[] = [];

  // 1. 가격 검증
  const priceValidation = validateSignalPrices(params.prices, params.direction);
  allFailures.push(...priceValidation.failureDetails);

  // 2. 신뢰도 검증
  const confidenceValidation = validateConfidence(params.confidence);
  allFailures.push(...confidenceValidation.failureDetails);

  // 3. 기술적 데이터 검증
  const technicalValidation = validateTechnicalData(params.technicalSnapshot);
  allFailures.push(...technicalValidation.failureDetails);

  const valid = allFailures.length === 0;

  logger.info('종합 신호 검증 완료', {
    direction: params.direction,
    valid,
    violationsCount: allFailures.length,
    violations: allFailures.map((failure) => failure.message),
    failureCodes: allFailures.map((failure) => failure.code),
  });

  return toValidationResult({
    failures: allFailures,
    riskRewardRatio: priceValidation.riskRewardRatio,
    stopLossPct: priceValidation.stopLossPct,
  });
}
