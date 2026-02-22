import type { TradeHistoryTab, TradeStatus } from '@/types/api/trade-history';

const tradeHistoryKeys = {
  all: ['trade-history'] as const,
  byFilters: (params?: {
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
  }) => [...tradeHistoryKeys.all, params ?? {}] as const,
};

export default tradeHistoryKeys;
