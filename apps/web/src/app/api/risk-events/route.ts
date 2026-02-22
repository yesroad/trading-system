import { NextResponse } from 'next/server';
import { DateTime } from 'luxon';
import { getRecentRiskEvents } from '@workspace/db-client';
import { nowIso } from '@workspace/shared-utils';
import { requireApiUser } from '@/lib/auth/require-api-user';
import type { RiskEventsResponse } from '@/types/api/risk-events';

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

export async function GET(req: Request) {
  try {
    const auth = await requireApiUser();
    if (auth instanceof NextResponse) return auth;

    const url = new URL(req.url);
    const severityParam = url.searchParams.get('severity');
    const hoursParam = url.searchParams.get('hours');
    const marketParam = url.searchParams.get('market');

    // 파라미터 파싱
    const severity = severityParam as 'low' | 'medium' | 'high' | 'critical' | null;
    const hours = hoursParam ? parseInt(hoursParam, 10) : 24;
    const market = normalizeMarket(marketParam);

    // Validate severity
    if (severity && !['low', 'medium', 'high', 'critical'].includes(severity)) {
      return NextResponse.json(
        { error: { message: 'Invalid severity parameter' } },
        { status: 400 },
      );
    }

    // Validate hours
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

    // DB 조회 (병렬 실행)
    const events = (await getRecentRiskEvents({
      severity: severity ?? undefined,
      limit: 200,
    })) as RiskEventRow[];

    // 시간 범위 필터링
    const cutoffMs = DateTime.utc().minus({ hours }).toMillis();
    const filtered = events.filter((event) => {
      const inferredMarket = inferEventMarket(event);
      if (market && inferredMarket !== market) return false;

      const createdAt = DateTime.fromISO(event.created_at, { setZone: true });
      if (!createdAt.isValid) return false;
      const createdMs = createdAt.toUTC().toMillis();
      return createdMs >= cutoffMs;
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

    const criticalCount = mapped.filter((event) => event.severity === 'critical').length;

    // High 이벤트 개수 집계
    const highCount = mapped.filter((event) => event.severity === 'high').length;

    const response: RiskEventsResponse = {
      events: mapped,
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
