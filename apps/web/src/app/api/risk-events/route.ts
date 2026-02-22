import { NextResponse } from 'next/server';
import { DateTime } from 'luxon';
import { getRecentRiskEvents } from '@workspace/db-client';
import { nowIso } from '@workspace/shared-utils';
import { requireApiUser } from '@/lib/auth/require-api-user';
import type {
  IncidentDTO,
  IncidentSeverity,
  IncidentType,
  RiskEventsResponse,
} from '@/types/api/risk-events';

export const runtime = 'nodejs';

type ApiMarketCode = 'CRYPTO' | 'KR' | 'US';

type RiskEventRow = {
  id: string;
  event_type: string;
  violation_type: string | null;
  symbol: string | null;
  violation_details: unknown;
  severity: 'low' | 'medium' | 'high' | 'critical';
  created_at: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizeMarket(raw: unknown): ApiMarketCode | null {
  const value = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (!value) return null;
  if (value === 'CRYPTO' || value === 'COIN' || value === 'UPBIT') return 'CRYPTO';
  if (value === 'KR' || value === 'KRX' || value === 'KOREA' || value === 'KIS') return 'KR';
  if (value === 'US' || value === 'USA' || value === 'NYSE' || value === 'NASDAQ' || value === 'YF')
    return 'US';
  return null;
}

function inferMarketFromSymbol(symbolRaw: string | null): ApiMarketCode | null {
  const symbol = String(symbolRaw ?? '')
    .trim()
    .toUpperCase();
  if (!symbol) return null;

  if (symbol.startsWith('KRW-')) return 'CRYPTO';
  if (symbol.startsWith('KRX:') || /^\d{6}$/.test(symbol)) return 'KR';
  if (symbol.startsWith('US:')) return 'US';
  return 'US';
}

function inferEventMarket(event: RiskEventRow): ApiMarketCode | null {
  const details = asRecord(event.violation_details);
  if (details) {
    const fromDetails =
      normalizeMarket(details.market) ??
      normalizeMarket(details.exchange) ??
      normalizeMarket(details.broker) ??
      normalizeMarket(details.source);
    if (fromDetails) return fromDetails;
  }

  return inferMarketFromSymbol(event.symbol);
}

function detectIncidentType(event: RiskEventRow): IncidentType {
  const details = asRecord(event.violation_details);
  const text = [
    event.event_type,
    event.violation_type ?? '',
    details ? JSON.stringify(details) : '',
  ]
    .join(' ')
    .toUpperCase();

  if (text.includes('CIRCUIT') || text.includes('BREAKER')) return 'CIRCUIT_BREAKER';
  if (text.includes('DB_SYNC') || text.includes('SCHEMA') || text.includes('RECONCILE')) {
    return 'DB_SYNC';
  }
  if (text.includes('CONNECT') || text.includes('WORKER') || text.includes('BROKER_DOWN')) {
    return 'BROKER_CONNECTIVITY';
  }
  if (text.includes('ORDER') || text.includes('FILLED') || text.includes('EXECUTION')) {
    return 'BROKER_ORDER_FAILURES';
  }
  if (text.includes('STALE') || text.includes('FRESHNESS') || text.includes('DELAY')) {
    return 'DATA_FRESHNESS';
  }
  return 'RISK_RULE';
}

function toIncidentSeverity(raw: RiskEventRow['severity']): IncidentSeverity {
  if (raw === 'critical') return 'CRITICAL';
  if (raw === 'high' || raw === 'medium') return 'WARN';
  return 'INFO';
}

function chooseSeverity(a: IncidentSeverity, b: IncidentSeverity): IncidentSeverity {
  const rank: Record<IncidentSeverity, number> = {
    INFO: 1,
    WARN: 2,
    CRITICAL: 3,
  };
  return rank[a] >= rank[b] ? a : b;
}

function playbookPath(type: IncidentType): string | null {
  const map: Record<IncidentType, string> = {
    CIRCUIT_BREAKER: '/playbooks/circuit-breaker',
    DB_SYNC: '/playbooks/db-sync-reconcile',
    BROKER_CONNECTIVITY: '/playbooks/broker-connectivity',
    BROKER_ORDER_FAILURES: '/playbooks/order-failure',
    DATA_FRESHNESS: '/playbooks/data-freshness',
    RISK_RULE: '/playbooks/risk-rule',
  };
  return map[type];
}

function incidentTitle(type: IncidentType): string {
  const map: Record<IncidentType, string> = {
    CIRCUIT_BREAKER: 'Circuit Breaker Triggered',
    DB_SYNC: 'DB Sync Degraded',
    BROKER_CONNECTIVITY: 'Broker Connectivity Issue',
    BROKER_ORDER_FAILURES: 'Broker Order Failures',
    DATA_FRESHNESS: 'Data Freshness Degraded',
    RISK_RULE: 'Risk Rule Violations',
  };
  return map[type];
}

export async function GET(req: Request) {
  try {
    const auth = await requireApiUser();
    if (auth instanceof NextResponse) return auth;

    const url = new URL(req.url);
    const severityParam = url.searchParams.get('severity');
    const hoursParam = url.searchParams.get('hours');
    const marketParam = url.searchParams.get('market');

    const severity = severityParam as 'low' | 'medium' | 'high' | 'critical' | null;
    const hours = hoursParam ? parseInt(hoursParam, 10) : 24;
    const market = normalizeMarket(marketParam);

    if (severity && !['low', 'medium', 'high', 'critical'].includes(severity)) {
      return NextResponse.json(
        { error: { message: 'Invalid severity parameter' } },
        { status: 400 },
      );
    }

    if (isNaN(hours) || hours < 1 || hours > 168) {
      return NextResponse.json(
        { error: { message: 'Invalid hours parameter (must be 1-168)' } },
        { status: 400 },
      );
    }

    if (marketParam && !market) {
      return NextResponse.json(
        { error: { message: 'Invalid market parameter (CRYPTO | KR | US)' } },
        { status: 400 },
      );
    }

    const events = (await getRecentRiskEvents({
      severity: severity ?? undefined,
      limit: 400,
    })) as RiskEventRow[];

    const cutoffMs = DateTime.utc().minus({ hours }).toMillis();
    const filtered = events.filter((event) => {
      const inferredMarket = inferEventMarket(event);
      if (market && inferredMarket !== market) return false;

      const createdAt = DateTime.fromISO(event.created_at, { setZone: true });
      if (!createdAt.isValid) return false;
      return createdAt.toUTC().toMillis() >= cutoffMs;
    });

    const mapped = filtered.map((event) => {
      const details = asRecord(event.violation_details);
      return {
        id: event.id,
        event_type: event.event_type,
        violation_type: event.violation_type,
        symbol: event.symbol,
        violation_details: details,
        severity: event.severity,
        created_at: event.created_at,
        market: inferEventMarket(event),
      };
    });

    const incidentMap = new Map<string, IncidentDTO>();
    mapped.forEach((event) => {
      const type = detectIncidentType({
        ...event,
        violation_details: event.violation_details,
      });
      const marketCode = event.market ?? 'ALL';
      const key = `${type}|${marketCode}`;
      const severityMapped = toIncidentSeverity(event.severity);

      const prev = incidentMap.get(key);
      if (!prev) {
        incidentMap.set(key, {
          id: key,
          type,
          severity: severityMapped,
          title: incidentTitle(type),
          summary: event.violation_type ?? event.event_type,
          market: marketCode,
          count: 1,
          error_count: event.severity === 'critical' || event.severity === 'high' ? 1 : 0,
          last_triggered_at: event.created_at,
          playbook_path: playbookPath(type),
        });
        return;
      }

      prev.count += 1;
      if (event.severity === 'critical' || event.severity === 'high') {
        prev.error_count += 1;
      }
      prev.severity = chooseSeverity(prev.severity, severityMapped);
      const prevMs = DateTime.fromISO(prev.last_triggered_at, { setZone: true }).toMillis();
      const currentMs = DateTime.fromISO(event.created_at, { setZone: true }).toMillis();
      if (currentMs > prevMs) {
        prev.last_triggered_at = event.created_at;
      }
      incidentMap.set(key, prev);
    });

    const incidents = Array.from(incidentMap.values()).sort((a, b) => {
      const rank: Record<IncidentSeverity, number> = {
        CRITICAL: 3,
        WARN: 2,
        INFO: 1,
      };
      if (rank[a.severity] !== rank[b.severity]) {
        return rank[b.severity] - rank[a.severity];
      }
      const aMs = DateTime.fromISO(a.last_triggered_at, { setZone: true }).toMillis();
      const bMs = DateTime.fromISO(b.last_triggered_at, { setZone: true }).toMillis();
      return bMs - aMs;
    });

    const criticalCount = mapped.filter((event) => event.severity === 'critical').length;
    const highCount = mapped.filter((event) => event.severity === 'high').length;

    const response: RiskEventsResponse = {
      events: mapped,
      incidents,
      meta: {
        total: mapped.length,
        criticalCount,
        highCount,
        generatedAtUtc: nowIso(),
      },
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('[risk-events API] Error:', error);
    return NextResponse.json(
      {
        error: {
          message: error instanceof Error ? error.message : 'Unknown error',
        },
      },
      { status: 500 },
    );
  }
}
