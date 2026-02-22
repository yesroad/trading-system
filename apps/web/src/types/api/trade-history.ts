export type TradeStatus =
  | 'SUCCESS'
  | 'SKIPPED'
  | 'FAILED_BROKER'
  | 'REJECTED_RISK'
  | 'SYNC_FAILED_DB'
  | 'CANCELED'
  | 'PENDING';

export type TradeHistoryTab = 'ALL' | 'SUCCESS' | 'FAILED' | 'SKIPPED';

export type RejectReason =
  | 'INSUFFICIENT_BALANCE'
  | 'SPOT_SELL_WITHOUT_HOLDINGS'
  | 'RISK_LIMIT_EXCEEDED'
  | 'CIRCUIT_BREAKER_BLOCKED'
  | 'DATA_STALE'
  | 'DB_SYNC_DEGRADED';

export type ExitReason = 'TP' | 'SL' | 'MANUAL' | 'CIRCUIT_BREAKER' | 'FORCE_RECONCILE';

export interface TradeExecutionDTO {
  id: string;
  broker: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  status: string;
  trade_status: TradeStatus;
  reject_reason: RejectReason | null;
  error_summary: string | null;
  decision_reason: string | null;
  risk_decision_summary: string | null;
  quantity: number;
  price: number;
  requested_price: number | null;
  executed_qty: number;
  executed_price: number;
  pnl_amount: number | null;
  pnl_rate_pct: number | null;
  market: 'CRYPTO' | 'KR' | 'US' | null;
  metadata: Record<string, unknown>;
  request_payload: Record<string, unknown> | null;
  broker_response: Record<string, unknown> | null;
  trace_id: string | null;
  entry_price: number | null;
  target_price: number | null;
  stop_price: number | null;
  exit_price: number | null;
  outcome: ExitReason | null;
  no_protection: boolean;
  executed_at: string | null;
  created_at: string;
}

export interface TradeHistoryResponse {
  trades: TradeExecutionDTO[];
  meta: {
    total: number;
    page: number;
    pageSize: number;
    hasMore: boolean;
    generatedAtUtc: string;
  };
}
