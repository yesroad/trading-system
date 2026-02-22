export type SignalIdentity = {
  id: string;
  market: string;
  symbol: string;
};

export function dedupeLatestSignalsByMarketSymbol<T extends SignalIdentity>(
  signals: readonly T[],
): {
  latestSignals: T[];
  supersededSignals: T[];
} {
  const latestSignals: T[] = [];
  const supersededSignals: T[] = [];
  const seenSymbolKeys = new Set<string>();

  for (const signal of signals) {
    const symbolKey = `${signal.market}:${signal.symbol}`;
    if (seenSymbolKeys.has(symbolKey)) {
      supersededSignals.push(signal);
      continue;
    }

    seenSymbolKeys.add(symbolKey);
    latestSignals.push(signal);
  }

  return { latestSignals, supersededSignals };
}
