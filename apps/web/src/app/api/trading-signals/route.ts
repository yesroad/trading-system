import { NextResponse } from 'next/server';
import { getUnconsumedSignals } from '@workspace/db-client';
import { nowIso } from '@workspace/shared-utils';
import { requireApiUser } from '@/lib/auth/require-api-user';
import type { TradingSignalsResponse } from '@/types/api/trading-signals';

export const runtime = 'nodejs';

type ApiMarketCode = 'CRYPTO' | 'KR' | 'US';
type DbMarketCode = 'CRYPTO' | 'KRX' | 'US';

function normalizeInputMarket(raw: string | null): ApiMarketCode | null {
  const value = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (!value) return null;
  if (value === 'CRYPTO' || value === 'COIN') return 'CRYPTO';
  if (value === 'KR' || value === 'KRX' || value === 'KOREA') return 'KR';
  if (value === 'US' || value === 'USA' || value === 'NYSE' || value === 'NASDAQ') return 'US';
  return null;
}

function toDbMarket(market: ApiMarketCode | null): DbMarketCode | undefined {
  if (!market) return undefined;
  if (market === 'KR') return 'KRX';
  return market;
}

function toApiMarket(market: string): ApiMarketCode {
  return market === 'KRX' ? 'KR' : (market as ApiMarketCode);
}

export async function GET(req: Request) {
  try {
    const auth = await requireApiUser();
    if (auth instanceof NextResponse) return auth;

    const url = new URL(req.url);
    const marketParam = url.searchParams.get('market');
    const minConfidenceParam = url.searchParams.get('minConfidence');

    // 파라미터 파싱
    const market = normalizeInputMarket(marketParam);
    const minConfidence = minConfidenceParam ? parseFloat(minConfidenceParam) : 0;

    // Validate market
    if (marketParam && !market) {
      return NextResponse.json(
        { error: { message: 'Invalid market parameter (CRYPTO | KR | US)' } },
        { status: 400 },
      );
    }

    // Validate minConfidence
    if (isNaN(minConfidence) || minConfidence < 0 || minConfidence > 1) {
      return NextResponse.json(
        { error: { message: 'Invalid minConfidence parameter (must be 0-1)' } },
        { status: 400 },
      );
    }

    // DB 조회
    const signals = await getUnconsumedSignals({
      market: toDbMarket(market),
      minConfidence: minConfidence > 0 ? minConfidence : undefined,
    });

    const normalizedSignals = signals.map((signal) => ({
      ...signal,
      market: toApiMarket(signal.market),
    }));

    // 최대 50개로 제한
    const limited = normalizedSignals.slice(0, 50);

    // 평균 신뢰도 계산
    const avgConfidence =
      limited.length > 0 ? limited.reduce((sum, s) => sum + s.confidence, 0) / limited.length : 0;

    const response: TradingSignalsResponse = {
      signals: limited,
      meta: {
        total: limited.length,
        averageConfidence: parseFloat(avgConfidence.toFixed(3)),
        generatedAtUtc: nowIso(),
      },
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('[trading-signals API] Error:', error);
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
