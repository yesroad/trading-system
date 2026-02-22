import '@workspace/shared-utils/env-loader';
import Big from 'big.js';
import { DateTime } from 'luxon';
import { createLogger, nowIso, serializeError, sleep } from '@workspace/shared-utils';
import {
  countUnconsumedSignals,
  getUnconsumedSignals,
  markSignalConsumed,
  upsertWorkerStatus,
  type WorkerState,
} from '@workspace/db-client';

import { EXECUTE_MARKETS, marketToBroker, type Market } from './config/markets.js';
import { TRADING_CONFIG } from './config/trading.js';
import { checkAllGuards } from './decision/guards.js';
import { dedupeLatestSignalsByMarketSymbol } from './decision/signal-dedupe.js';
import { enqueueNotificationEvent } from './db/notifications.js';
import { KISClient } from './brokers/kis/client.js';
import { UpbitClient } from './brokers/upbit/client.js';

// ✨ Phase 3-6: 새로운 모듈 import
import { validateTradeRisk } from './risk/validator.js';
import { checkCircuitBreaker } from './risk/circuit-breaker.js';
import { logACEEntry } from './compliance/ace-logger.js';
import { startOutcomeTracking } from './compliance/outcome-tracker.js';
import { executeOrder } from './execution/order-executor.js';
import {
  reconcileTradeCostsOnce,
  startCostReconciliation,
} from './reconciliation/cost-reconciler.js';

const logger = createLogger('trade-executor');

const clients = {
  KIS: new KISClient(),
  UPBIT: new UpbitClient(),
} as const;

const marketRunning = new Map<Market, boolean>();
const EXECUTABLE_SIGNAL_TYPES = ['BUY', 'SELL'] as const;
const BUY_SIGNAL_TYPES = ['BUY'] as const;
const SELL_SIGNAL_TYPES = ['SELL'] as const;
const CRYPTO_MIN_ORDER_NOTIONAL_KRW = new Big(5000);
const TRADE_EXECUTOR_WORKER = 'trade-executor';

function buildWorkerRunMode(): string {
  const liveMode = TRADING_CONFIG.dryRun ? 'DRY_RUN' : 'LIVE';
  const loopMode = TRADING_CONFIG.loopMode ? 'LOOP' : 'ONCE';
  return `${liveMode}:${loopMode}:${TRADING_CONFIG.tradeExecutorRunMode}`;
}

async function reportWorkerStatus(
  state: WorkerState,
  message: string,
  options?: { markSuccess?: boolean },
): Promise<void> {
  const eventAt = nowIso();
  const lastSuccessPatch = options?.markSuccess ? { last_success_at: eventAt } : {};
  try {
    await upsertWorkerStatus({
      service: TRADE_EXECUTOR_WORKER,
      state,
      run_mode: buildWorkerRunMode(),
      message,
      last_event_at: eventAt,
      ...lastSuccessPatch,
    });
  } catch (error: unknown) {
    logger.error('worker_status 업데이트 실패', {
      state,
      message,
      error: serializeError(error),
    });
  }
}

function nowMinuteKey(): string {
  const iso = DateTime.now().toUTC().startOf('minute').toISO();
  return iso ?? String(DateTime.now().toMillis());
}

function getMarketIntervalMs(market: Market): number {
  if (market === 'CRYPTO') return TRADING_CONFIG.loopIntervalCryptoSec * 1000;
  if (market === 'US') return TRADING_CONFIG.loopIntervalUsSec * 1000;
  return TRADING_CONFIG.loopIntervalKrSec * 1000;
}

type SignalDropReason =
  | 'CONFIDENCE_FILTERED'
  | 'INVALID_SIGNAL_TYPE'
  | 'SUPERSEDED_SIGNAL'
  | 'RISK_VALIDATION_FAILED'
  | 'CRYPTO_MIN_NOTIONAL'
  | 'PROCESSING_ERROR';

function logSignalDropped(params: {
  market: Market;
  reason: SignalDropReason;
  signalId?: string;
  symbol?: string;
  detail?: string;
}): void {
  logger.warn('신호 탈락', {
    market: params.market,
    reason: params.reason,
    signalId: params.signalId,
    symbol: params.symbol,
    detail: params.detail,
  });
}

function isMarketOpen(market: Market): boolean {
  if (!TRADING_CONFIG.enableMarketHoursGuard) return true;
  if (TRADING_CONFIG.tradeExecutorRunMode === 'NO_CHECK') return true;
  if (market === 'CRYPTO') return true;

  if (market === 'KRX') {
    const now = DateTime.now().setZone('Asia/Seoul');
    if (now.weekday === 6 || now.weekday === 7) return false;

    const minutes = now.hour * 60 + now.minute;
    if (TRADING_CONFIG.tradeExecutorRunMode === 'EXTENDED') {
      return minutes >= 8 * 60 && minutes <= 16 * 60;
    }
    if (TRADING_CONFIG.tradeExecutorRunMode === 'PREMARKET') {
      return minutes >= 8 * 60 && minutes <= 9 * 60;
    }
    if (TRADING_CONFIG.tradeExecutorRunMode === 'AFTERMARKET') {
      return minutes >= 15 * 60 + 30 && minutes <= 16 * 60;
    }
    return minutes >= 9 * 60 && minutes <= 15 * 60 + 30;
  }

  const now = DateTime.now().setZone('America/New_York');
  if (now.weekday === 6 || now.weekday === 7) return false;

  const minutes = now.hour * 60 + now.minute;
  if (TRADING_CONFIG.tradeExecutorRunMode === 'EXTENDED') {
    return minutes >= 4 * 60 && minutes <= 20 * 60;
  }
  if (TRADING_CONFIG.tradeExecutorRunMode === 'PREMARKET') {
    return minutes >= 4 * 60 && minutes <= 9 * 60 + 30;
  }
  if (TRADING_CONFIG.tradeExecutorRunMode === 'AFTERMARKET') {
    return minutes >= 16 * 60 && minutes <= 20 * 60;
  }
  return minutes >= 9 * 60 + 30 && minutes <= 16 * 60;
}

/**
 * ✨ 새로운 거래 파이프라인
 *
 * 1. 가드 체크
 * 2. 미소비 신호 조회
 * 3. 리스크 검증
 * 4. ACE 로그 생성
 * 5. 주문 실행
 * 6. 신호 소비 표시
 */
async function runMarketLoop(market: Market): Promise<void> {
  if (marketRunning.get(market)) {
    logger.warn('시장 루프 중복 실행 스킵', { market });
    return;
  }

  marketRunning.set(market, true);
  await reportWorkerStatus('running', `시장 루프 시작 (market=${market})`);

  try {
    // ========================================
    // 1. 장시간 체크
    // ========================================
    if (!isMarketOpen(market)) {
      logger.info('장시간 외 시장 루프 스킵', { market });
      await reportWorkerStatus('skipped', `장시간 외 스킵 (market=${market})`);
      return;
    }

    // ========================================
    // 2. 가드 체크
    // ========================================
    const guards = await checkAllGuards();
    if (guards.recovered) {
      await enqueueNotificationEvent({
        sourceService: 'trade-executor',
        eventType: 'GUARD_RECOVERED',
        level: 'INFO',
        market,
        title: '거래 재개',
        message: `system_guard 자동 복구 완료 (market=${market})`,
        dedupeKey: `guard-recovered:${market}:${nowMinuteKey()}`,
        payload: { guards },
      });
    }

    if (!guards.allowed) {
      logger.warn('가드 차단으로 시장 루프 스킵', {
        market,
        reasons: guards.reasons,
      });

      await enqueueNotificationEvent({
        sourceService: 'trade-executor',
        eventType: 'GUARD_BLOCKED',
        level: 'WARNING',
        market,
        title: '거래 차단',
        message: `system_guard/daily limit 차단: ${guards.reasons.join(' | ')}`,
        dedupeKey: `guard-blocked:${market}:${nowMinuteKey()}`,
        payload: { guards },
      });
      await reportWorkerStatus(
        'skipped',
        `가드 차단 스킵 (market=${market}, reasons=${guards.reasons.join(' | ')})`,
      );
      return;
    }

    // ========================================
    // 3. ✨ 미소비 신호 조회 (NEW)
    // ========================================
    const buyMinConfidence = TRADING_CONFIG.minConfidence;
    const [totalBuySignals, totalSellSignals, buySignals, sellSignals] = await Promise.all([
      countUnconsumedSignals({
        market,
        signalTypes: [...BUY_SIGNAL_TYPES],
      }),
      countUnconsumedSignals({
        market,
        signalTypes: [...SELL_SIGNAL_TYPES],
      }),
      getUnconsumedSignals({
        market,
        minConfidence: buyMinConfidence,
        signalTypes: [...BUY_SIGNAL_TYPES],
      }),
      getUnconsumedSignals({
        market,
        signalTypes: [...SELL_SIGNAL_TYPES],
      }),
    ]);

    const signals = [...buySignals, ...sellSignals].sort((left, right) =>
      right.created_at.localeCompare(left.created_at),
    );

    const totalBuySellSignals = totalBuySignals + totalSellSignals;
    const confidenceFilteredCount = Math.max(0, totalBuySignals - buySignals.length);

    logger.info('신호 게이트 결과', {
      market,
      signalTypes: [...EXECUTABLE_SIGNAL_TYPES],
      minConfidence: buyMinConfidence,
      buyMinConfidence,
      totalBuySignals,
      totalSellSignals,
      totalBuySellSignals,
      passedSignals: signals.length,
      passedBuySignals: buySignals.length,
      passedSellSignals: sellSignals.length,
      confidenceFilteredCount,
    });

    if (confidenceFilteredCount > 0) {
      logSignalDropped({
        market,
        reason: 'CONFIDENCE_FILTERED',
        detail: `buyMinConfidence=${buyMinConfidence}, filtered=${confidenceFilteredCount}`,
      });
    }

    if (signals.length === 0) {
      logger.info('실행 가능한 미소비 신호 없음', {
        market,
        minConfidence: buyMinConfidence,
        signalTypes: [...EXECUTABLE_SIGNAL_TYPES],
      });
      await reportWorkerStatus('success', `미소비 신호 없음 (market=${market})`, {
        markSuccess: true,
      });
      return;
    }

    logger.info('미소비 신호 발견', {
      market,
      count: signals.length,
    });

    // 동일 심볼의 오래된 신호는 최신 신호에 의해 대체 처리
    const { latestSignals, supersededSignals } = dedupeLatestSignalsByMarketSymbol(signals);

    for (const supersededSignal of supersededSignals) {
      logSignalDropped({
        market,
        reason: 'SUPERSEDED_SIGNAL',
        signalId: supersededSignal.id,
        symbol: supersededSignal.symbol,
        detail: '동일 심볼 최신 신호가 이미 존재',
      });
      await markSignalConsumed(supersededSignal.id);
    }

    if (supersededSignals.length > 0) {
      logger.info('동일 심볼 구버전 신호 정리 완료', {
        market,
        supersededSignals: supersededSignals.length,
        remainingSignals: latestSignals.length,
      });
    }

    // ========================================
    // 4. ✨ 각 신호에 대해 처리 (NEW)
    // ========================================
    let executedCount = 0;
    let rejectedCount = 0;
    let errorCount = 0;

    for (const signal of latestSignals) {
      try {
        if (signal.signal_type !== 'BUY' && signal.signal_type !== 'SELL') {
          logSignalDropped({
            market,
            reason: 'INVALID_SIGNAL_TYPE',
            signalId: signal.id,
            symbol: signal.symbol,
            detail: `signal_type=${signal.signal_type}`,
          });
          rejectedCount++;
          await markSignalConsumed(signal.id);
          continue;
        }

        logger.info('신호 처리 시작', {
          signalId: signal.id,
          symbol: signal.symbol,
          signalType: signal.signal_type,
          confidence: signal.confidence,
        });

        // 4-1. ✨ 리스크 검증 (Phase 4)
        const riskValidation = await validateTradeRisk({
          symbol: signal.symbol,
          signalType: signal.signal_type as 'BUY' | 'SELL',
          market: signal.market,
          broker: signal.broker,
          entry: new Big(signal.entry_price),
          stopLoss: new Big(signal.stop_loss),
          signalConfidence: signal.confidence,
        });

        if (!riskValidation.approved) {
          logSignalDropped({
            market,
            reason: 'RISK_VALIDATION_FAILED',
            signalId: signal.id,
            symbol: signal.symbol,
            detail: riskValidation.violations.join(' | '),
          });

          rejectedCount++;

          // 신호 소비 표시
          await markSignalConsumed(signal.id);
          continue;
        }

        logger.info('리스크 검증 통과', {
          signalId: signal.id,
          symbol: signal.symbol,
          positionSize: riskValidation.positionSize.toString(),
          positionValue: riskValidation.positionValue.toString(),
        });

        if (signal.market === 'CRYPTO') {
          const orderNotional = riskValidation.positionSize.times(new Big(signal.entry_price));
          if (orderNotional.lt(CRYPTO_MIN_ORDER_NOTIONAL_KRW)) {
            logSignalDropped({
              market,
              reason: 'CRYPTO_MIN_NOTIONAL',
              signalId: signal.id,
              symbol: signal.symbol,
              detail: `orderNotional=${orderNotional.toFixed(0)} KRW < 5000 KRW`,
            });

            rejectedCount++;
            await markSignalConsumed(signal.id);
            continue;
          }
        }

        // 4-2. ✨ ACE 로그 생성 (Phase 5)
        const aceLogId = await logACEEntry({
          signal,
          riskValidation,
        });

        logger.info('ACE 로그 생성 완료', {
          signalId: signal.id,
          aceLogId,
        });

        // 4-3. ✨ 주문 실행 (Phase 7)
        const orderResult = await executeOrder(
          {
            symbol: signal.symbol,
            broker: signal.broker,
            market: signal.market,
            side: signal.signal_type as 'BUY' | 'SELL',
            qty: riskValidation.positionSize,
            price: new Big(signal.entry_price),
            orderType: 'market',
            dryRun: TRADING_CONFIG.dryRun,
            aceLogId,
          },
          clients,
        );

        if (orderResult.success) {
          if (orderResult.skipped) {
            logger.info('주문 스킵', {
              signalId: signal.id,
              symbol: signal.symbol,
              reason: orderResult.skipReason,
              tradeId: orderResult.tradeId,
              dryRun: orderResult.dryRun,
            });
            rejectedCount++;
          } else {
            logger.info('주문 실행 성공', {
              signalId: signal.id,
              symbol: signal.symbol,
              tradeId: orderResult.tradeId,
              orderId: orderResult.orderId,
              executedPrice: orderResult.executedPrice,
              dryRun: orderResult.dryRun,
            });
            executedCount++;
          }
        } else {
          logger.error('주문 실행 실패', {
            signalId: signal.id,
            symbol: signal.symbol,
            error: orderResult.error,
          });
          errorCount++;
        }

        // 4-4. ✨ 신호 소비 표시
        await markSignalConsumed(signal.id);

        logger.info('신호 처리 완료', {
          signalId: signal.id,
          symbol: signal.symbol,
          aceLogId,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logSignalDropped({
          market,
          reason: 'PROCESSING_ERROR',
          signalId: signal.id,
          symbol: signal.symbol,
          detail,
        });
        logger.error('신호 처리 중 에러', {
          signalId: signal.id,
          symbol: signal.symbol,
          error,
        });

        errorCount++;

        // 에러 발생 시에도 신호 소비 표시 (무한 재시도 방지)
        await markSignalConsumed(signal.id);
      }
    }

    logger.info('시장 루프 완료', {
      market,
      signals: latestSignals.length,
      executed: executedCount,
      rejected: rejectedCount,
      error: errorCount,
      dryRun: TRADING_CONFIG.dryRun,
    });
    await reportWorkerStatus(
      'success',
      `시장 루프 완료 (market=${market}, executed=${executedCount}, rejected=${rejectedCount}, error=${errorCount})`,
      { markSuccess: true },
    );
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.error('시장 루프 실패', { market, error: msg });
    await reportWorkerStatus('failed', `시장 루프 실패 (market=${market}, error=${msg})`);
  } finally {
    marketRunning.set(market, false);
  }
}

export async function mainLoop(): Promise<void> {
  if (!TRADING_CONFIG.enabled) {
    logger.warn('TRADE_EXECUTOR_ENABLED=false, 루프 실행 중단');
    await reportWorkerStatus('skipped', 'TRADE_EXECUTOR_ENABLED=false');
    return;
  }

  for (const market of EXECUTE_MARKETS) {
    await runMarketLoop(market);
  }
}

/**
 * ✨ 서킷 브레이커 주기적 체크 (Phase 4)
 *
 * 5분마다 서킷 브레이커 상태를 확인합니다.
 */
function startCircuitBreakerMonitoring(): void {
  logger.info('서킷 브레이커 모니터링 시작 (5분 간격)', {
    markets: EXECUTE_MARKETS,
  });

  const runCircuitBreakerChecks = async () => {
    for (const market of EXECUTE_MARKETS) {
      const broker = marketToBroker(market);
      try {
        await checkCircuitBreaker({ broker, market });
      } catch (error) {
        logger.error('서킷 브레이커 체크 실패', { broker, market, error });
      }
    }
  };

  void runCircuitBreakerChecks();

  setInterval(
    () => {
      void runCircuitBreakerChecks();
    },
    5 * 60 * 1000,
  );
}

async function startLoopMode(): Promise<void> {
  logger.info('루프 모드 시작', {
    markets: EXECUTE_MARKETS,
    dryRun: TRADING_CONFIG.dryRun,
  });

  // ✨ 서킷 브레이커 모니터링 시작 (Phase 4)
  startCircuitBreakerMonitoring();

  // ✨ Outcome 추적 시작 (Phase 5)
  startOutcomeTracking();

  // 브로커 원천 수수료/세금 정산 워커 시작
  startCostReconciliation();

  // 시작 시 1회 즉시 실행
  await mainLoop();

  const timers = EXECUTE_MARKETS.map((market) => {
    const intervalMs = getMarketIntervalMs(market);
    logger.info('시장 루프 스케줄 등록', { market, intervalMs });

    return setInterval(() => {
      void runMarketLoop(market);
    }, intervalMs);
  });

  const shutdown = () => {
    logger.info('종료 시그널 수신, 루프 중지');
    for (const timer of timers) clearInterval(timer);
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // 프로세스 유지
  while (true) {
    await sleep(1000);
  }
}

async function main(): Promise<void> {
  await reportWorkerStatus('running', 'trade-executor 부팅');

  logger.info('🚀 trade-executor 시작 (Phase 6 - Full Integration)', {
    enabled: TRADING_CONFIG.enabled,
    dryRun: TRADING_CONFIG.dryRun,
    loopMode: TRADING_CONFIG.loopMode,
    executeMarkets: EXECUTE_MARKETS,
  });

  if (!TRADING_CONFIG.loopMode) {
    await mainLoop();
    await reconcileTradeCostsOnce();
    await reportWorkerStatus('success', '단일 실행 완료', { markSuccess: true });
    return;
  }

  await startLoopMode();
}

main().catch((e: unknown) => {
  logger.error('trade-executor 치명적 오류', { error: serializeError(e) });
  void reportWorkerStatus('failed', `치명적 오류: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
