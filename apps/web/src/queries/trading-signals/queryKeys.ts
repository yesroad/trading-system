import type { SignalQueueStatus } from '@/types/api/trading-signals';

const tradingSignalsKeys = {
  all: ['trading-signals'] as const,
  byMarket: (
    market?: 'CRYPTO' | 'KR' | 'US',
    minConfidence?: number,
    queueStatus?: SignalQueueStatus,
  ) => [...tradingSignalsKeys.all, { market, minConfidence, queueStatus }] as const,
};

export default tradingSignalsKeys;
