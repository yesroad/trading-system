/**
 * KIS (모의/실전) - 토큰 발급 + 국내주식 현재가/랭킹 조회
 */

import { TokenManager, TokenCooldownError, KisTokenError } from '@workspace/kis-auth';
import { DateTime } from 'luxon';
import type { Nullable } from '@workspace/shared-utils';
import Big from 'big.js';
import {
  KIS_BASE_URL,
  KIS_APP_KEY,
  KIS_APP_SECRET,
  KIS_ACCOUNT_NO,
  KIS_ACCOUNT_PRODUCT_CD,
  KIS_TR_PREFIX,
} from './kisConfig.js';

// 토큰 매니저 인스턴스 생성 (모듈 스코프)
const tokenManager = new TokenManager('kis-collector');

// 에러 클래스 re-export
export { TokenCooldownError, KisTokenError };

type KisPriceResponse = {
  output?: {
    stck_prpr?: string; // 현재가 (string number)
  };
};

// 예수금 캐시 (60초)
let cachedBalance: Nullable<{ value: number; fetchedAt: number }> = null;
const BALANCE_CACHE_MS = 60_000;

/**
 * 국내주식 현재가 조회
 * @param code 종목코드 (예: "005930")
 */
export async function fetchKrxPrice(code: string) {
  const token = await tokenManager.getToken();

  const url = new URL(`${KIS_BASE_URL}/uapi/domestic-stock/v1/quotations/inquire-price`);
  url.searchParams.set('FID_COND_MRKT_DIV_CODE', 'J');
  url.searchParams.set('FID_INPUT_ISCD', code);

  const res = await fetch(url, {
    headers: {
      authorization: `Bearer ${token}`,
      appkey: KIS_APP_KEY,
      appsecret: KIS_APP_SECRET,
      tr_id: 'FHKST01010100',
      custtype: 'P',
    },
  });

  if (!res.ok) {
    const text = await res.text();
    console.error(`[kis-collector] 현재가 조회 실패 ${code}`, text);
    throw new Error(`KIS price failed: ${res.status}`);
  }

  const json = (await res.json()) as KisPriceResponse;

  const priceStr = json.output?.stck_prpr;
  if (!priceStr) {
    console.error(`[kis-collector] 현재가 응답 형식 오류 ${code}`, json);
    throw new Error('invalid KIS price response');
  }

  return { price: Number(priceStr), raw: json };
}

type KisBalanceResponse = {
  output1?: Array<{
    pdno?: string; // 종목코드
    hldg_qty?: string; // 보유수량
    pchs_avg_pric?: string; // 평균매입단가
  }>;
  output2?: Array<{
    dnca_tot_amt?: string; // 예수금
  }>;
  rt_cd?: string;
  msg_cd?: string;
  msg1?: string;
};

export type KisPositionSnapshot = {
  symbol: string;
  qty: string;
  avg_price: string;
};

export type KisAccountSnapshot = {
  cash: Nullable<number>;
  positions: KisPositionSnapshot[];
};

// 계좌 스냅샷 캐시 (60초)
let cachedSnapshot: Nullable<{ value: KisAccountSnapshot; fetchedAt: number }> = null;

function toNonNegativeBig(value: string | undefined): Big {
  if (!value || value.trim().length === 0) return new Big(0);
  try {
    const parsed = new Big(value.replaceAll(',', '').trim());
    return parsed.gte(0) ? parsed : new Big(0);
  } catch {
    return new Big(0);
  }
}

function parsePositions(rows: KisBalanceResponse['output1']): KisPositionSnapshot[] {
  if (!rows || rows.length === 0) return [];

  const positions: KisPositionSnapshot[] = [];
  for (const row of rows) {
    const symbol = row.pdno?.trim();
    if (!symbol) continue;

    positions.push({
      symbol,
      qty: toNonNegativeBig(row.hldg_qty).toString(),
      avg_price: toNonNegativeBig(row.pchs_avg_pric).toString(),
    });
  }

  return positions;
}

/**
 * 계좌 스냅샷 조회 (예수금 + 보유 종목)
 * - 60초 캐시
 * - 실패 시 캐시 fallback
 */
export async function fetchAccountSnapshot(): Promise<KisAccountSnapshot> {
  const now = DateTime.now().toMillis();

  if (cachedSnapshot && now - cachedSnapshot.fetchedAt < BALANCE_CACHE_MS) {
    return cachedSnapshot.value;
  }

  try {
    const token = await tokenManager.getToken();
    const trId = `${KIS_TR_PREFIX}TTC8434R`;

    const url = new URL(`${KIS_BASE_URL}/uapi/domestic-stock/v1/trading/inquire-balance`);
    url.searchParams.set('CANO', KIS_ACCOUNT_NO);
    url.searchParams.set('ACNT_PRDT_CD', KIS_ACCOUNT_PRODUCT_CD);
    url.searchParams.set('AFHR_FLPR_YN', 'N');
    url.searchParams.set('OFL_YN', '');
    url.searchParams.set('INQR_DVSN', '02');
    url.searchParams.set('UNPR_DVSN', '01');
    url.searchParams.set('FUND_STTL_ICLD_YN', 'N');
    url.searchParams.set('FNCG_AMT_AUTO_RDPT_YN', 'N');
    url.searchParams.set('PRCS_DVSN', '01');
    url.searchParams.set('CTX_AREA_FK100', '');
    url.searchParams.set('CTX_AREA_NK100', '');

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
      console.error(`[kis-collector] 계좌 스냅샷 조회 실패: ${res.status} | tr_id: ${trId}`, text);
      return cachedSnapshot?.value ?? { cash: null, positions: [] };
    }

    const json = (await res.json()) as KisBalanceResponse;
    if (json.rt_cd === '1') {
      const errMsg = json.msg1 || json.msg_cd || 'unknown error';
      console.error(
        `[kis-collector] 계좌 스냅샷 조회 오류: ${json.msg_cd} - ${errMsg} | tr_id: ${trId}`,
      );
      return cachedSnapshot?.value ?? { cash: null, positions: [] };
    }

    const cashBig = toNonNegativeBig(json.output2?.[0]?.dnca_tot_amt);
    const cashNumber = Number(cashBig.toString());
    const cash = Number.isFinite(cashNumber) ? cashNumber : null;
    const positions = parsePositions(json.output1);
    const snapshot: KisAccountSnapshot = { cash, positions };

    cachedSnapshot = {
      value: snapshot,
      fetchedAt: now,
    };

    if (cash !== null) {
      console.log('[kis-collector] ✅ 예수금 조회 성공:', Math.floor(cash).toLocaleString(), 'KRW');
    }

    return snapshot;
  } catch (e) {
    if (e instanceof TokenCooldownError) {
      return cachedSnapshot?.value ?? { cash: null, positions: [] };
    }
    console.error('[kis-collector] 계좌 스냅샷 조회 예외:', e);
    return cachedSnapshot?.value ?? { cash: null, positions: [] };
  }
}

/**
 * 예수금 조회 (KIS API)
 *
 * 엔드포인트: /uapi/domestic-stock/v1/trading/inquire-balance
 * - 응답: output2[0].dnca_tot_amt (예수금)
 * - 60초 캐싱
 * - 실패 시: 캐시 있으면 캐시 사용, 없으면 null
 */
export async function fetchAccountBalance(): Promise<Nullable<number>> {
  const snapshot = await fetchAccountSnapshot();
  if (snapshot.cash !== null) {
    cachedBalance = { value: snapshot.cash, fetchedAt: DateTime.now().toMillis() };
  }
  return snapshot.cash;
}
