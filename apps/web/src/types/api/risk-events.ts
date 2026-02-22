export interface RiskEventDTO {
  id: string;
  event_type: string;
  violation_type: string | null;
  symbol: string | null;
  violation_details: Record<string, unknown> | null;
  severity: 'low' | 'medium' | 'high' | 'critical';
  created_at: string;
  market: 'CRYPTO' | 'KR' | 'US' | null;
}

export type IncidentType =
  | 'CIRCUIT_BREAKER'
  | 'DB_SYNC'
  | 'BROKER_CONNECTIVITY'
  | 'BROKER_ORDER_FAILURES'
  | 'DATA_FRESHNESS'
  | 'RISK_RULE';

export type IncidentSeverity = 'INFO' | 'WARN' | 'CRITICAL';

export interface IncidentDTO {
  id: string;
  type: IncidentType;
  severity: IncidentSeverity;
  title: string;
  summary: string;
  market: 'CRYPTO' | 'KR' | 'US' | 'ALL';
  count: number;
  error_count: number;
  last_triggered_at: string;
  playbook_path: string | null;
}

export interface RiskEventsResponse {
  events: RiskEventDTO[];
  incidents: IncidentDTO[];
  meta: {
    total: number;
    criticalCount: number;
    highCount: number;
    generatedAtUtc: string;
  };
}
