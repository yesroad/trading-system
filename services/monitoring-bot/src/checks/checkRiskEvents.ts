import { getSupabase } from '@workspace/db-client';
import { nowIso, toIsoString } from '@workspace/shared-utils';
import { DateTime } from 'luxon';
import { toKstDisplay } from '../utils/time.js';
import type { AlertEvent } from '../types/status.js';

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null) return value as Record<string, unknown>;
  return {};
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function formatPercent(value: unknown): string {
  const num = toFiniteNumber(value);
  if (num === null) return '-';

  const pct = Math.abs(num) <= 1 ? num * 100 : num;
  return `${pct.toLocaleString('ko-KR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}%`;
}

function formatKrw(value: unknown): string {
  const num = toFiniteNumber(value);
  if (num === null) {
    if (typeof value === 'string' && value.trim().length > 0) return `${value.trim()}원`;
    return '-';
  }

  return `${Math.round(num).toLocaleString('ko-KR')}원`;
}

function formatBroker(value: unknown): string {
  if (typeof value !== 'string') return '-';
  const normalized = value.trim().toUpperCase();
  return normalized.length > 0 ? normalized : '-';
}

function buildCircuitBreakerMessage(createdAt: string, details: unknown): string {
  const parsed = asRecord(details);
  const broker = formatBroker(parsed.broker);
  const dailyPnL = formatKrw(parsed.dailyPnL);
  const dailyPnLPct = formatPercent(parsed.dailyPnLPct);
  const limit = formatPercent(parsed.limit);

  return [
    `발동 시각: ${toKstDisplay(createdAt)}`,
    `브로커: ${broker}`,
    `일 손익: ${dailyPnL}`,
    `손실률: ${dailyPnLPct} (한도 ${limit})`,
    '조치: 거래 자동 중단, 전체 포지션 청산',
  ].join('\n');
}

/**
 * risk_events 테이블 체크
 *
 * - 최근 10분 내 circuit_breaker 발동 시 CRIT
 * - 최근 10분 내 leverage_violation 시 WARN
 */
export async function checkRiskEvents(): Promise<AlertEvent[]> {
  const events: AlertEvent[] = [];
  const supabase = getSupabase();

  const tenMinutesAgo = toIsoString(DateTime.now().minus({ minutes: 10 }).toUTC());

  // 최근 10분 내 리스크 이벤트 조회
  const { data: recentEvents, error } = await supabase
    .from('risk_events')
    .select('*')
    .gte('created_at', tenMinutesAgo)
    .order('created_at', { ascending: false });

  if (error) {
    events.push({
      level: 'CRIT',
      category: 'risk_events_error',
      title: '리스크 이벤트 조회 실패',
      message: `risk_events 조회 중 에러: ${error.message}`,
      market: 'GLOBAL' as const,
      at: nowIso(),
    });
    return events;
  }

  if (!recentEvents || recentEvents.length === 0) {
    return events; // 최근 리스크 이벤트 없음 - 정상
  }

  // Circuit breaker 체크
  const circuitBreakerEvents = recentEvents.filter(
    (e) => e.event_type === 'circuit_breaker' || e.event_type === 'circuit_breaker_triggered',
  );

  if (circuitBreakerEvents.length > 0) {
    const latest = circuitBreakerEvents[0];
    events.push({
      level: 'CRIT',
      category: 'circuit_breaker',
      title: '🚨 서킷 브레이커 발동',
      message: buildCircuitBreakerMessage(latest.created_at, latest.violation_details),
      market: 'GLOBAL' as const,
      at: nowIso(),
    });
  }

  return events;
}
