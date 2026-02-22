/**
 * KIS (모의/실전) - 토큰 발급 + 해외주식 계좌 스냅샷 조회
 */

import { TokenManager, TokenCooldownError, KisTokenError } from '@workspace/kis-auth';
import { envNumber, sleep, type Nullable } from '@workspace/shared-utils';
import Big from 'big.js';
import { DateTime } from 'luxon';
import {
  KIS_BASE_URL,
  KIS_APP_KEY,
  KIS_APP_SECRET,
  KIS_ACCOUNT_NO,
  KIS_ACCOUNT_PRODUCT_CD,
  KIS_TR_PREFIX,
} from './kisConfig.js';

// 토큰 매니저 인스턴스 생성 (모듈 스코프)
const tokenManager = new TokenManager('yf-collector');

// 에러 클래스 re-export
export { TokenCooldownError, KisTokenError };

type KisOverseasPositionRow = {
  pdno?: string; // 상품번호(티커)
  prdt_name?: string; // 상품명
  cblc_qty13?: string; // 잔고수량
  ord_psbl_qty1?: string; // 주문가능수량
  pchs_avg_pric?: string; // 평균매입단가(환경/응답별 가변)
  avg_unpr3?: string; // 평균단가(환경/응답별 가변)
  pchs_avg_pric2?: string; // 평균단가(환경/응답별 가변)
};

type KisOverseasCashRow = {
  crcy_cd?: string; // 통화코드
  frcr_dncl_amt_2?: string; // 외화예수금액
};

type KisOverseasBalanceResponse = {
  output1?: KisOverseasPositionRow[];
  output2?: KisOverseasCashRow[] | KisOverseasCashRow;
  rt_cd?: string;
  msg_cd?: string;
  msg1?: string;
};

export type KisOverseasPositionSnapshot = {
  symbol: string;
  qty: string;
  avg_price: string;
};

export type KisOverseasAccountSnapshot = {
  cash: Nullable<number>;
  positions: KisOverseasPositionSnapshot[];
  source: 'live' | 'cache' | 'fallback-empty';
};

type CachedSnapshot = {
  value: KisOverseasAccountSnapshot;
  fetchedAt: number;
};

const BALANCE_CACHE_MS = 60_000;
const KIS_NO_DATA_MSG_CD = '70070000';
const US_EXCHANGE_CODES = ['NASD', 'NYSE', 'AMEX'] as const;
const exchangeIntervalMs = envNumber('YF_KIS_EXCHANGE_INTERVAL_MS', 450) ?? 450;
const BALANCE_EXCHANGE_INTERVAL_MS = Math.max(0, Math.floor(exchangeIntervalMs));

let cachedSnapshot: Nullable<CachedSnapshot> = null;
let cachedBalance: Nullable<{ value: number; fetchedAt: number }> = null;

function parsePositiveBig(value: unknown): Big {
  if (typeof value !== 'string') return new Big(0);
  const trimmed = value.replaceAll(',', '').trim();
  if (!trimmed) return new Big(0);
  try {
    const parsed = new Big(trimmed);
    return parsed.gt(0) ? parsed : new Big(0);
  } catch {
    return new Big(0);
  }
}

function parseCashAmount(output2: KisOverseasBalanceResponse['output2']): Big | null {
  const row = Array.isArray(output2) ? output2[0] : output2;
  if (!row) return null;
  const cash = parsePositiveBig(row.frcr_dncl_amt_2);
  return cash.gte(0) ? cash : null;
}

function pickAvgPrice(row: KisOverseasPositionRow): Big {
  const candidates: Array<unknown> = [row.pchs_avg_pric, row.avg_unpr3, row.pchs_avg_pric2];
  for (const candidate of candidates) {
    const avg = parsePositiveBig(candidate);
    if (avg.gt(0)) return avg;
  }
  return new Big(0);
}

function pickPositionQty(row: KisOverseasPositionRow): Big {
  const balanceQty = parsePositiveBig(row.cblc_qty13);
  const orderableQty = parsePositiveBig(row.ord_psbl_qty1);
  return balanceQty.gte(orderableQty) ? balanceQty : orderableQty;
}

function mergePosition(params: {
  map: Map<string, { qty: Big; avgPrice: Big }>;
  symbol: string;
  qty: Big;
  avgPrice: Big;
}): void {
  const existing = params.map.get(params.symbol);
  if (!existing) {
    params.map.set(params.symbol, {
      qty: params.qty,
      avgPrice: params.avgPrice,
    });
    return;
  }

  const nextQty = existing.qty.plus(params.qty);
  if (nextQty.lte(0)) {
    params.map.set(params.symbol, {
      qty: new Big(0),
      avgPrice: existing.avgPrice,
    });
    return;
  }

  const existingCost = existing.avgPrice.gt(0) ? existing.avgPrice.times(existing.qty) : new Big(0);
  const incomingCost = params.avgPrice.gt(0) ? params.avgPrice.times(params.qty) : new Big(0);
  const totalCost = existingCost.plus(incomingCost);
  const nextAvg = totalCost.gt(0) ? totalCost.div(nextQty) : existing.avgPrice;

  params.map.set(params.symbol, {
    qty: nextQty,
    avgPrice: nextAvg,
  });
}

async function requestOverseasBalance(params: {
  token: string;
  trId: string;
  exchangeCode: string;
}): Promise<{ response: KisOverseasBalanceResponse | null; noData: boolean; failed: boolean }> {
  const { token, trId, exchangeCode } = params;
  const url = new URL(`${KIS_BASE_URL}/uapi/overseas-stock/v1/trading/inquire-balance`);
  url.searchParams.set('CANO', KIS_ACCOUNT_NO);
  url.searchParams.set('ACNT_PRDT_CD', KIS_ACCOUNT_PRODUCT_CD);
  url.searchParams.set('OVRS_EXCG_CD', exchangeCode);
  url.searchParams.set('TR_CRCY_CD', 'USD');
  url.searchParams.set('CTX_AREA_FK200', '');
  url.searchParams.set('CTX_AREA_NK200', '');

  const res = await fetch(url, {
    headers: {
      authorization: `Bearer ${token}`,
      appkey: KIS_APP_KEY,
      appsecret: KIS_APP_SECRET,
      tr_id: trId,
      custtype: 'P',
    },
  });

  if (!res.ok) {
    const text = await res.text();
    console.error(
      `[yf-collector] 해외계좌 조회 실패: ${res.status} | tr_id: ${trId} | exch=${exchangeCode}`,
      text,
    );
    return { response: null, noData: false, failed: true };
  }

  const json = (await res.json()) as KisOverseasBalanceResponse;
  if (json.rt_cd === '1') {
    const isNoData = json.msg_cd === KIS_NO_DATA_MSG_CD;
    if (!isNoData) {
      console.error(
        `[yf-collector] 해외계좌 조회 오류: ${json.msg_cd} - ${json.msg1 ?? ''} | tr_id: ${trId} | exch=${exchangeCode}`,
      );
    }
    return {
      response: isNoData ? { output1: [], output2: undefined } : null,
      noData: isNoData,
      failed: !isNoData,
    };
  }

  return { response: json, noData: false, failed: false };
}

/**
 * 해외주식 계좌 스냅샷 조회 (USD 예수금 + 보유종목)
 * - 60초 캐싱
 * - 실패 시 캐시 fallback
 */
export async function fetchOverseasAccountSnapshot(): Promise<KisOverseasAccountSnapshot> {
  const now = DateTime.now().toMillis();
  if (cachedSnapshot && now - cachedSnapshot.fetchedAt < BALANCE_CACHE_MS) {
    return {
      ...cachedSnapshot.value,
      source: 'cache',
    };
  }

  try {
    const token = await tokenManager.getToken();
    const trId = `${KIS_TR_PREFIX}TTS3012R`;
    const positionMap = new Map<string, { qty: Big; avgPrice: Big }>();

    let cashUsd: Big | null = null;
    let failedCount = 0;
    let noDataCount = 0;

    for (let index = 0; index < US_EXCHANGE_CODES.length; index += 1) {
      const exchangeCode = US_EXCHANGE_CODES[index];
      const result = await requestOverseasBalance({ token, trId, exchangeCode });
      if (result.failed) {
        failedCount += 1;
      } else {
        if (result.noData) noDataCount += 1;
        if (result.response) {
          const parsedCash = parseCashAmount(result.response.output2);
          if (parsedCash) {
            cashUsd = cashUsd === null || parsedCash.gt(cashUsd) ? parsedCash : cashUsd;
          }

          const rows = Array.isArray(result.response.output1) ? result.response.output1 : [];
          for (const row of rows) {
            const symbol = row.pdno?.trim().toUpperCase() ?? '';
            if (!symbol) continue;

            const qty = pickPositionQty(row);
            if (qty.lte(0)) continue;

            const avgPrice = pickAvgPrice(row);
            mergePosition({
              map: positionMap,
              symbol,
              qty,
              avgPrice,
            });
          }
        }
      }

      if (index < US_EXCHANGE_CODES.length - 1 && BALANCE_EXCHANGE_INTERVAL_MS > 0) {
        await sleep(BALANCE_EXCHANGE_INTERVAL_MS);
      }
    }

    if (cashUsd === null && positionMap.size === 0 && noDataCount > 0) {
      cashUsd = new Big(0);
    }

    if (failedCount === US_EXCHANGE_CODES.length && cachedSnapshot) {
      return {
        ...cachedSnapshot.value,
        source: 'cache',
      };
    }

    const positions: KisOverseasPositionSnapshot[] = [];
    for (const [symbol, item] of positionMap) {
      positions.push({
        symbol,
        qty: item.qty.toString(),
        avg_price: item.avgPrice.toString(),
      });
    }

    const cashNumber = cashUsd ? Number(cashUsd.toString()) : null;
    const snapshot: KisOverseasAccountSnapshot = {
      cash: Number.isFinite(cashNumber) ? cashNumber : null,
      positions,
      source: 'live',
    };

    cachedSnapshot = {
      value: snapshot,
      fetchedAt: now,
    };
    if (snapshot.cash !== null) {
      cachedBalance = { value: snapshot.cash, fetchedAt: now };
      console.log('[yf-collector] 해외계좌 스냅샷 갱신 (USD):', Math.floor(snapshot.cash));
    }

    return snapshot;
  } catch (e) {
    if (e instanceof TokenCooldownError) {
      if (cachedSnapshot) {
        return {
          ...cachedSnapshot.value,
          source: 'cache',
        };
      }
      return {
        cash: null,
        positions: [],
        source: 'fallback-empty',
      };
    }
    console.error('[yf-collector] 해외계좌 스냅샷 조회 예외:', e);
    if (cachedSnapshot) {
      return {
        ...cachedSnapshot.value,
        source: 'cache',
      };
    }
    return {
      cash: null,
      positions: [],
      source: 'fallback-empty',
    };
  }
}

/**
 * 해외주식 예수금 조회 (하위 호환)
 */
export async function fetchOverseasAccountBalance(): Promise<number | null> {
  const now = DateTime.now().toMillis();
  if (cachedBalance && now - cachedBalance.fetchedAt < BALANCE_CACHE_MS) {
    return cachedBalance.value;
  }

  const snapshot = await fetchOverseasAccountSnapshot();
  if (snapshot.cash !== null) {
    cachedBalance = { value: snapshot.cash, fetchedAt: now };
  }
  return snapshot.cash;
}
