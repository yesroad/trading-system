import { getSupabase } from '@workspace/db-client';
import { nowIso, toIsoString } from '@workspace/shared-utils';
import { DateTime } from 'luxon';
import type { AlertEvent } from '../types/status.js';

type RecentTradeRow = {
  id: string | number;
  status: string;
  error: string | null;
  metadata: Record<string, unknown> | null;
};

function isNonActionableFailureMessage(message: string | null): boolean {
  if (!message) return false;
  const normalized = message.replace(/\s+/g, '').toLowerCase();

  return (
    normalized.includes('주문가능한최소금액') ||
    normalized.includes('최소금액은5000krw') ||
    normalized.includes('최소주문금액') ||
    normalized.includes('최소주문금액이상으로주문해주세요') ||
    normalized.includes('다음마켓에없는종목') ||
    normalized.includes('주문가능한금액(') ||
    normalized.includes('주문가능한금액이부족') ||
    normalized.includes('잔고가부족') ||
    normalized.includes('insufficientbalance') ||
    normalized.includes('insufficientfunds') ||
    normalized.includes('minimumordernotional') ||
    normalized.includes('minimumorderamount') ||
    normalized.includes('marketnotfound')
  );
}

function isNonActionableFailedTrade(trade: RecentTradeRow): boolean {
  if (trade.status !== 'failed') return false;
  if (isNonActionableFailureMessage(trade.error)) return true;

  const source = typeof trade.metadata?.source === 'string' ? trade.metadata.source : '';
  if (source === 'circuit_breaker_liquidation') return true;
  return false;
}

/**
 * trades 테이블 체크
 *
 * - 최근 1시간 내 실패율 30% 이상 시 WARN
 * - 최근 1시간 내 실패율 50% 이상 시 CRIT
 */
export async function checkTrades(): Promise<AlertEvent[]> {
  const events: AlertEvent[] = [];
  const supabase = getSupabase();

  const oneHourAgo = toIsoString(DateTime.now().minus({ hours: 1 }).toUTC());

  // 최근 1시간 내 거래 조회
  const { data: recentTrades, error } = await supabase
    .from('trades')
    .select('id, status, error, metadata, created_at')
    .gte('created_at', oneHourAgo)
    .order('created_at', { ascending: false });

  if (error) {
    events.push({
      level: 'CRIT',
      category: 'trades_error',
      title: '거래 기록 조회 실패',
      message: `trades 조회 중 에러: ${error.message}`,
      market: 'GLOBAL' as const,
      at: nowIso(),
    });
    return events;
  }

  if (!recentTrades || recentTrades.length === 0) {
    return events; // 최근 거래 없음 - 정상 (또는 비활성)
  }

  const normalizedTrades = (recentTrades as Record<string, unknown>[]).map(
    (row): RecentTradeRow => ({
      id: typeof row.id === 'string' || typeof row.id === 'number' ? row.id : 'unknown',
      status: String(row.status ?? ''),
      error: typeof row.error === 'string' ? row.error : null,
      metadata:
        row.metadata && typeof row.metadata === 'object'
          ? (row.metadata as Record<string, unknown>)
          : null,
    }),
  );

  // simulated는 실제 주문 실패율 계산 모수에서 제외한다.
  const executableTrades = normalizedTrades.filter(
    (t) => t.status === 'filled' || t.status === 'failed',
  );
  if (executableTrades.length === 0) return events;

  const actionableTrades = executableTrades.filter((trade) => !isNonActionableFailedTrade(trade));
  if (actionableTrades.length === 0) return events;

  // 표본이 너무 작으면 오탐을 줄이기 위해 CRIT 알림을 만들지 않는다.
  if (actionableTrades.length < 5) return events;

  const totalCount = actionableTrades.length;
  const failedCount = actionableTrades.filter((t) => t.status === 'failed').length;
  const failureRate = (failedCount / totalCount) * 100;

  if (failureRate >= 50) {
    const filteredCount = executableTrades.length - actionableTrades.length;
    events.push({
      level: 'CRIT',
      category: 'trades_high_failure',
      title: '거래 실패율 높음 (심각)',
      message: [
        `최근 1시간 거래(집계대상): ${totalCount}건`,
        `실패: ${failedCount}건 (${failureRate.toFixed(1)}%)`,
        `제외: ${filteredCount}건 (simulated/최소금액미만/잔고부족/상장폐지 등)`,
        `조치 필요: 브로커 API 상태 확인, 주문 로직 점검`,
      ].join('\n'),
      market: 'GLOBAL' as const,
      at: nowIso(),
    });
  }

  return events;
}
