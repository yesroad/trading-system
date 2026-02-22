import { useQuery } from '@tanstack/react-query';
import tradingSignalsService from '@/services/api/trading-signals';
import tradingSignalsKeys from './queryKeys';
import type { SignalQueueStatus } from '@/types/api/trading-signals';

export function useTradingSignalsQuery(
  options: {
    market?: 'CRYPTO' | 'KR' | 'US';
    minConfidence?: number;
    queueStatus?: SignalQueueStatus;
    refetchInterval?: number | false;
  } = {},
) {
  const { market, minConfidence = 0.5, queueStatus, refetchInterval = 10_000 } = options;

  return useQuery({
    queryKey: tradingSignalsKeys.byMarket(market, minConfidence, queueStatus),
    queryFn: () => tradingSignalsService.getSignals({ market, minConfidence, queueStatus }),
    staleTime: 8_000,
    refetchInterval,
    refetchIntervalInBackground: false,
    retry: 1,
  });
}
