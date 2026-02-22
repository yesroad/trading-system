import Big from 'big.js';
import { DateTime } from 'luxon';
import { normalizeUtcIso, type Nullable } from '@workspace/shared-utils';

const DASHBOARD_TIME_ZONE = 'Asia/Seoul';
const DASHBOARD_LOCALE = 'ko-KR';
const UNKNOWN_TEXT = '정보 없음';
const KRW_FORMATTER = new Intl.NumberFormat(DASHBOARD_LOCALE, {
  maximumFractionDigits: 0,
});

export function formatLocalDateTime(isoUtc: Nullable<string>): string {
  if (!isoUtc) return UNKNOWN_TEXT;
  const dt = DateTime.fromISO(normalizeUtcIso(isoUtc), { zone: 'utc' }).setZone(
    DASHBOARD_TIME_ZONE,
  );
  if (!dt.isValid) return UNKNOWN_TEXT;
  return dt.toFormat('yyyy-LL-dd HH:mm:ss');
}

export function formatLagMinutes(minutes: Nullable<number>): string {
  if (minutes === null) return UNKNOWN_TEXT;
  if (minutes <= 0) return '방금';
  return `${minutes}분 전`;
}

export function toPercentString(value: string | number | Nullable<number>, fixed = 2): string {
  if (value === null) return UNKNOWN_TEXT;
  try {
    return `${new Big(value).toFixed(fixed)}%`;
  } catch {
    return UNKNOWN_TEXT;
  }
}

export function formatCurrency(value: Nullable<string>): string {
  if (value === null) return UNKNOWN_TEXT;
  try {
    const amount = new Big(value).round(0, 0);
    const numeric = Number(amount.toString());
    if (!Number.isFinite(numeric)) return UNKNOWN_TEXT;
    return `${KRW_FORMATTER.format(numeric)}원`;
  } catch {
    return UNKNOWN_TEXT;
  }
}

export function formatConfidence(value: string | number): string {
  try {
    const num = typeof value === 'number' ? value * 100 : new Big(value).times(100);
    return `${new Big(num).toFixed(1)}%`;
  } catch {
    return UNKNOWN_TEXT;
  }
}

export function formatNumber(value: number | string, decimals = 2): string {
  try {
    const num = typeof value === 'string' ? parseFloat(value) : value;
    if (!Number.isFinite(num)) return UNKNOWN_TEXT;
    return num.toFixed(decimals);
  } catch {
    return UNKNOWN_TEXT;
  }
}

export function signalTypeTone(type: 'BUY' | 'SELL' | 'HOLD'): string {
  const tones = {
    BUY: 'bg-emerald-100 text-emerald-700',
    SELL: 'bg-rose-100 text-rose-700',
    HOLD: 'bg-slate-100 text-slate-700',
  };
  return tones[type];
}

export function severityTone(severity: 'low' | 'medium' | 'high' | 'critical'): string {
  const tones = {
    low: 'bg-slate-100 text-slate-700',
    medium: 'bg-blue-100 text-blue-700',
    high: 'bg-amber-100 text-amber-700',
    critical: 'bg-rose-100 text-rose-700',
  };
  return tones[severity];
}

export function sideTone(side: 'BUY' | 'SELL'): string {
  return side === 'BUY' ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700';
}
