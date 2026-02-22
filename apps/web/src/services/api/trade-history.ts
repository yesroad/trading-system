import Services from '../client';
import type { TradeHistoryResponse, TradeHistoryTab, TradeStatus } from '@/types/api/trade-history';

class TradeHistoryService extends Services {
  getTrades(params?: {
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
  }): Promise<TradeHistoryResponse> {
    return this.get<TradeHistoryResponse>('/', params);
  }
}

const tradeHistoryService = new TradeHistoryService({
  baseURL: '/api/trade-history',
});

export default tradeHistoryService;
