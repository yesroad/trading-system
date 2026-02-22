import { useQuery } from '@tanstack/react-query';
import riskEventsService from '@/services/api/risk-events';
import riskEventsKeys from './queryKeys';

export function useRiskEventsQuery(
  options: {
    severity?: 'low' | 'medium' | 'high' | 'critical';
    hours?: number;
    market?: 'CRYPTO' | 'KR' | 'US';
    refetchInterval?: number | false;
  } = {},
) {
  const { severity, hours = 24, market, refetchInterval = 15_000 } = options;

  return useQuery({
    queryKey: riskEventsKeys.byFilters(severity, hours, market),
    queryFn: () => riskEventsService.getEvents({ severity, hours, market }),
    staleTime: 12_000,
    refetchInterval,
    refetchIntervalInBackground: false,
    retry: 1,
  });
}
