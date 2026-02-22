import { createLogger, isUuid } from '@workspace/shared-utils';

type AiAnalysisIdTarget = 'trading_signals' | 'signal_generation_failures';
type CompatibilityMode = 'unknown' | 'compatible' | 'incompatible';

const logger = createLogger('db-client:ai-analysis-id');
const compatibilityByTarget: Partial<Record<AiAnalysisIdTarget, CompatibilityMode>> = {};
const nonUuidObservedByTarget: Partial<Record<AiAnalysisIdTarget, boolean>> = {};

function isAiAnalysisIdTypeError(message: string): boolean {
  return /invalid input syntax for type (uuid|bigint|integer|numeric)/i.test(message);
}

function getMode(target: AiAnalysisIdTarget): CompatibilityMode {
  return compatibilityByTarget[target] ?? 'unknown';
}

/**
 * 현재 프로세스에서 관측한 호환성 상태에 따라 ai_analysis_id 값을 반환한다.
 * - incompatible 상태면 null로 강제하여 반복 실패를 막는다.
 */
export function resolveAiAnalysisIdForInsert(
  target: AiAnalysisIdTarget,
  aiAnalysisId?: string,
): string | null {
  if (!aiAnalysisId) return null;
  if (getMode(target) === 'incompatible') return null;

  if (target === 'trading_signals' && !isUuid(aiAnalysisId)) {
    if (!nonUuidObservedByTarget[target]) {
      nonUuidObservedByTarget[target] = true;
      logger.warn('ai_analysis_id가 UUID 형식이 아니어서 연동을 건너뜁니다', {
        target,
        aiAnalysisId,
      });
    }
    return null;
  }

  return aiAnalysisId;
}

/**
 * ai_analysis_id 포함 insert 성공 시 호환 상태를 compatible로 기록한다.
 */
export function markAiAnalysisIdCompatible(target: AiAnalysisIdTarget): void {
  if (getMode(target) !== 'compatible') {
    compatibilityByTarget[target] = 'compatible';
  }
}

/**
 * 타입 불일치 에러면 incompatible로 전환하고 재시도 신호를 반환한다.
 */
export function shouldRetryWithoutAiAnalysisId(params: {
  target: AiAnalysisIdTarget;
  aiAnalysisId?: string;
  errorMessage: string;
}): boolean {
  if (!params.aiAnalysisId) return false;
  if (!isAiAnalysisIdTypeError(params.errorMessage)) return false;

  const previousMode = getMode(params.target);
  compatibilityByTarget[params.target] = 'incompatible';

  if (previousMode !== 'incompatible') {
    logger.warn('ai_analysis_id 타입 불일치 감지: null 저장으로 자동 전환', {
      target: params.target,
      aiAnalysisId: params.aiAnalysisId,
      errorMessage: params.errorMessage,
    });
  }

  return true;
}
