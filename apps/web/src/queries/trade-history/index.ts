import { useQuery } from '@tanstack/react-query';
import tradeHistoryService from '@/services/api/trade-history';
import tradeHistoryKeys from './queryKeys';
import type { TradeHistoryTab, TradeStatus } from '@/types/api/trade-history';

export function useTradeHistoryQuery(
  options: {
    market?: 'CRYPTO' | 'KR' | 'US';
    broker?: 'KIS' | 'UPBIT';
    status?: TradeStatus;
    tab?: TradeHistoryTab;
    symbol?: string;
    q?: string;
    from?: string;
    to?: string;
    page?: number;
    pageSize?: number;
    refetchInterval?: number | false;
  } = {},
) {
  const {
    market,
    broker,
    status,
    tab,
    symbol,
    q,
    from,
    to,
    page,
    pageSize,
    refetchInterval = 20_000,
  } = options;
  const params = { market, broker, status, tab, symbol, q, from, to, page, pageSize };

  return useQuery({
    queryKey: tradeHistoryKeys.byFilters(params),
    queryFn: () => tradeHistoryService.getTrades(params),
    staleTime: 15_000,
    refetchInterval,
    refetchIntervalInBackground: false,
    retry: 1,
  });
}
