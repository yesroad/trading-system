const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * 문자열이 UUID 형식인지 확인한다.
 */
export function isUuid(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return UUID_REGEX.test(value.trim());
}

/**
 * UUID 문자열을 정규화한다. 유효하지 않으면 null을 반환한다.
 */
export function normalizeUuid(value: unknown): string | null {
  if (!isUuid(value)) return null;
  return value.trim();
}
