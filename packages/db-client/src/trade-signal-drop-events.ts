import { nowIso } from '@workspace/shared-utils';
import { getSupabase } from './client.js';

export type TradeSignalDropEventInsertParams = {
  sourceService?: string;
  market?: string | null;
  signalId?: string | null;
  symbol?: string | null;
  reason: string;
  detail?: string | null;
  metadata?: Record<string, unknown>;
};

/**
 * trade_signal_drop_events에 신호 탈락/차단 사유를 기록한다.
 *
 * 운영 호환성을 위해 테이블/컬럼이 없으면 무시한다.
 */
export async function insertTradeSignalDropEvent(
  params: TradeSignalDropEventInsertParams,
): Promise<void> {
  const supabase = getSupabase();

  const payload = {
    created_at: nowIso(),
    source_service: params.sourceService ?? 'trade-executor',
    market: params.market ?? null,
    signal_id: params.signalId ?? null,
    symbol: params.symbol ?? null,
    reason: params.reason,
    detail: params.detail ?? null,
    metadata: params.metadata ?? {},
  };

  const { error } = await supabase.from('trade_signal_drop_events').insert(payload);

  if (!error) return;

  const code = (error as { code?: string }).code;
  if (code === '42P01' || code === '42703') {
    // additive rollout 단계: 스키마 미적용이면 저장만 건너뛴다.
    return;
  }

  throw new Error(`trade_signal_drop_events insert 실패: ${error.message}`);
}
