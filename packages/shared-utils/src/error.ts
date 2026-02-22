export interface SerializedError {
  name?: string;
  message: string;
  stack?: string;
  cause?: SerializedError | string;
  code?: string | number;
  status?: string | number;
  details?: unknown;
  hint?: string;
}

export interface SerializeErrorOptions {
  maxDepth?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asStringOrNumber(value: unknown): string | number | undefined {
  if (typeof value === 'string' || typeof value === 'number') {
    return value;
  }
  return undefined;
}

function serializeCause(
  cause: unknown,
  depth: number,
  maxDepth: number,
  seen: WeakSet<object>,
): SerializedError | string {
  if (typeof cause === 'string') {
    return cause;
  }
  return serializeErrorInternal(cause, depth + 1, maxDepth, seen);
}

function serializeErrorInternal(
  error: unknown,
  depth: number,
  maxDepth: number,
  seen: WeakSet<object>,
): SerializedError {
  if (depth > maxDepth) {
    return { message: '[error cause truncated]' };
  }

  if (error instanceof Error) {
    if (seen.has(error)) {
      return { message: '[circular error reference]' };
    }
    seen.add(error);

    const errorRecord = error as unknown as Record<string, unknown>;
    const serialized: SerializedError = {
      name: error.name,
      message: error.message || 'Unknown error',
      stack: error.stack,
      code: asStringOrNumber(errorRecord.code),
      status:
        asStringOrNumber(errorRecord.status) ??
        asStringOrNumber(errorRecord.statusCode),
      details: errorRecord.details,
      hint: asString(errorRecord.hint),
    };

    if (errorRecord.cause !== undefined) {
      serialized.cause = serializeCause(errorRecord.cause, depth, maxDepth, seen);
    }

    return serialized;
  }

  if (isRecord(error)) {
    if (seen.has(error)) {
      return { message: '[circular error reference]' };
    }
    seen.add(error);

    const message =
      asString(error.message) ??
      asString(error.error) ??
      'Non-Error object thrown';

    const serialized: SerializedError = {
      name: asString(error.name),
      message,
      stack: asString(error.stack),
      code: asStringOrNumber(error.code),
      status:
        asStringOrNumber(error.status) ??
        asStringOrNumber(error.statusCode),
      details: error.details,
      hint: asString(error.hint),
    };

    if (error.cause !== undefined) {
      serialized.cause = serializeCause(error.cause, depth, maxDepth, seen);
    }

    return serialized;
  }

  if (typeof error === 'string') {
    return {
      message: error,
    };
  }

  return {
    message: String(error),
  };
}

/**
 * Unknown 예외를 구조화된 JSON 형태로 직렬화합니다.
 *
 * - Error: name/message/stack/cause + code/status/details/hint
 * - Supabase/PostgREST 에러 객체: code/status/details/hint 강제 노출
 */
export function serializeError(
  error: unknown,
  options: SerializeErrorOptions = {},
): SerializedError {
  const maxDepth = options.maxDepth ?? 3;
  const seen = new WeakSet<object>();
  return serializeErrorInternal(error, 0, maxDepth, seen);
}
