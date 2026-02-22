import type { Nullable } from '@workspace/shared-utils';

export type MarketCode = 'CRYPTO' | 'KR' | 'US';
export type DashboardMarketFilter = MarketCode | 'ALL';
export type StatusFilter = 'OK' | 'WARN' | 'CRITICAL';

export type SnapshotMeta = {
  generatedAtUtc: string;
  force: boolean;
  ttlSeconds: number;
  cacheHit: boolean;
};

export type PortfolioMoney = {
  asset: string;
  invested: string;
  cash: string;
  realizedPnl: string;
  unrealizedPnl: string;
  pnl: string;
  pnlRatePct: Nullable<string>;
};

export type MarketPortfolioSummary = PortfolioMoney & {
  market: MarketCode;
  weightPct: string;
  positionCount: number;
};

export type MarketHealth = {
  market: MarketCode;
  service: string;
  state: Nullable<string>;
  displayStatus: 'MARKET' | 'SKIPPED' | 'STOP';
  lastEventAtUtc: Nullable<string>;
  healthy: boolean;
  reason: string;
};

export type SnapshotPosition = {
  id: string;
  broker: string;
  market: MarketCode;
  symbol: string;
  qty: string;
  avgPrice: Nullable<string>;
  currentPrice: Nullable<string>;
  invested: string;
  marketValue: Nullable<string>;
  realizedPnl: string;
  unrealizedPnl: Nullable<string>;
  pnl: Nullable<string>;
  pnlRatePct: Nullable<string>;
  updatedAtUtc: Nullable<string>;
  priceUpdatedAtUtc: Nullable<string>;
  costBasisKnown: boolean;
  priceAvailable: boolean;
  note: Nullable<string>;
};

export type PerformancePeriod = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ALL';

export type PerformanceMetrics = {
  totalTrades: number;
  winTrades: number;
  lossTrades: number;
  pnlAmount: Nullable<string>;
  pnlRatePct: Nullable<string>;
};

export type SnapshotPerformance = Record<PerformancePeriod, PerformanceMetrics>;

export type TradingMode = 'LIVE' | 'DRY_RUN' | 'PAUSED';
export type CircuitBreakerState = 'OFF' | 'ON' | 'TRIGGERED';
export type DbSyncStatus = 'OK' | 'DEGRADED';
export type BrokerConnectivityStatus = 'UP' | 'DEGRADED' | 'DOWN';
export type DataFreshnessStatus = 'FRESH' | 'STALE' | 'UNKNOWN';
export type OpsSystemState = 'RUNNING' | 'GUARD' | 'ERROR';
export type SnapshotFreshnessLevel = 'NORMAL' | 'DELAYED' | 'WARNING' | 'UNKNOWN';
export type SkipReasonCode =
  | 'CONFIDENCE_FILTERED'
  | 'RISK_VALIDATION_FAILED'
  | 'SYSTEM_GUARD'
  | 'COOLDOWN_ACTIVE';

export type BrokerConnectivity = {
  broker: 'UPBIT' | 'KIS' | 'YF';
  status: BrokerConnectivityStatus;
  lastSuccessAtUtc: Nullable<string>;
  message: string;
};

export type MarketDataFreshness = {
  market: MarketCode;
  status: DataFreshnessStatus;
  lastUpdatedAtUtc: Nullable<string>;
  delayMs: Nullable<number>;
};

export type SystemStatus = {
  systemState: OpsSystemState;
  tradingMode: TradingMode;
  timeline: {
    lastDataCollectedAtUtc: Nullable<string>;
    lastSignalGeneratedAtUtc: Nullable<string>;
    lastOrderExecutedAtUtc: Nullable<string>;
  };
  snapshotFreshness: {
    ageSec: Nullable<number>;
    level: SnapshotFreshnessLevel;
    checkedAtUtc: string;
  };
  circuitBreaker: {
    state: CircuitBreakerState;
    reason: Nullable<string>;
    triggeredAtUtc: Nullable<string>;
    cooldownUntilUtc: Nullable<string>;
    cooldownRemainingSec: number;
  };
  systemHealth: {
    dbConnection: 'UP' | 'DEGRADED';
    memoryUsageMb: Nullable<number>;
    recentErrorCount24h: number;
  };
  skipReasonSummary: Record<SkipReasonCode, number>;
  dbSync: {
    status: DbSyncStatus;
    reason: string;
    checkedAtUtc: string;
  };
  brokers: BrokerConnectivity[];
  dataFreshness: MarketDataFreshness[];
};

export type OpsSnapshot = {
  meta: SnapshotMeta;
  updatedAt: string;
  systemStatus: SystemStatus;
  total: PortfolioMoney & {
    positionCount: number;
  };
  byMarket: Record<MarketCode, MarketPortfolioSummary>;
  marketHealth: Record<MarketCode, MarketHealth>;
  positions: SnapshotPosition[];
  performance: SnapshotPerformance;
};
