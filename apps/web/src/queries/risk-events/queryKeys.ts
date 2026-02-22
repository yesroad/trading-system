const riskEventsKeys = {
  all: ['risk-events'] as const,
  byFilters: (
    severity?: 'low' | 'medium' | 'high' | 'critical',
    hours?: number,
    market?: 'CRYPTO' | 'KR' | 'US',
  ) => [...riskEventsKeys.all, { severity, hours, market }] as const,
};

export default riskEventsKeys;
