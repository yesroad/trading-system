const FALLBACK_PUBLIC_URL = 'http://localhost:3000';

function normalizePublicUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolvePublicUrl(options: {
  candidates: Array<string | null | undefined>;
  fallback?: string | null | undefined;
}): string {
  for (const candidate of options.candidates) {
    const normalized = normalizePublicUrl(candidate);
    if (normalized) return normalized;
  }

  const fallback = normalizePublicUrl(options.fallback);
  if (fallback) return fallback;

  return FALLBACK_PUBLIC_URL;
}
