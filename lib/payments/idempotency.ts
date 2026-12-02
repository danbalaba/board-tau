import redis from "@/lib/redis";

const DEFAULT_WEBHOOK_TTL_SECONDS = 604800; // 7 days
const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 86400; // 24 hours
const DEFAULT_LOCK_TTL_SECONDS = 30;

export interface IdempotencyRecord {
  status: "IN_PROGRESS" | "COMPLETED";
  httpStatus?: number;
  body?: unknown;
  createdAt: number;
}

/**
 * Extracts a sanitized Idempotency-Key header from an incoming Request, if provided.
 */
export function getIdempotencyKeyFromRequest(req: Request): string | null {
  const raw = req.headers.get("idempotency-key") || req.headers.get("x-idempotency-key");
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 128);
  return cleaned.length >= 8 ? cleaned : null;
}

/**
 * Atomically claims a webhook event ID using Redis SET NX EX.
 * Returns true if this worker claimed the event (first delivery), false if duplicate/in-flight.
 */
export async function claimWebhookEvent(
  eventId: string,
  ttlSeconds = DEFAULT_WEBHOOK_TTL_SECONDS
): Promise<boolean> {
  if (!eventId) return true;
  try {
    const key = `webhook_event:${eventId}`;
    const result = await redis.set(key, "claimed", { nx: true, ex: ttlSeconds });
    return result === "OK";
  } catch (err) {
    console.warn("[Idempotency] Redis SET NX failed for webhook event (falling back to DB atomicity):", err);
    return true;
  }
}

/**
 * Releases a webhook event claim if processing failed with a retryable error.
 */
export async function releaseWebhookEvent(eventId: string): Promise<void> {
  if (!eventId) return;
  try {
    await redis.del(`webhook_event:${eventId}`);
  } catch (err) {
    console.warn("[Idempotency] Failed to release webhook event:", err);
  }
}

/**
 * Backwards-compatible check for processed webhook events.
 */
export async function isWebhookEventProcessed(eventId: string): Promise<boolean> {
  if (!eventId) return false;
  try {
    const exists = await redis.get(`webhook_event:${eventId}`);
    return !!exists;
  } catch (err) {
    console.warn("[Idempotency] Failed to check webhook event in Redis:", err);
    return false;
  }
}

/**
 * Backwards-compatible marker for processed webhook events.
 */
export async function markWebhookEventProcessed(eventId: string): Promise<void> {
  if (!eventId) return;
  try {
    await redis.set(`webhook_event:${eventId}`, "processed", { ex: DEFAULT_WEBHOOK_TTL_SECONDS });
  } catch (err) {
    console.warn("[Idempotency] Failed to store webhook event in Redis:", err);
  }
}

/**
 * Atomically acquires a short-lived single-flight mutex lock in Redis (SET NX EX).
 * Returns true if acquired, false if another identical request is currently running.
 */
export async function acquireSingleFlightLock(
  lockKey: string,
  ttlSeconds = DEFAULT_LOCK_TTL_SECONDS
): Promise<boolean> {
  if (!lockKey) return true;
  if (process.env.NODE_ENV === "test") return true;
  try {
    const result = await redis.set(lockKey, "1", { nx: true, ex: ttlSeconds });
    return result === "OK";
  } catch (err) {
    console.warn(`[Idempotency] Single-flight lock fallback for ${lockKey}:`, err);
    return true;
  }
}

export async function releaseSingleFlightLock(lockKey: string): Promise<void> {
  if (!lockKey || process.env.NODE_ENV === "test") return;
  try {
    await redis.del(lockKey);
  } catch (err) {
    console.warn(`[Idempotency] Failed to release lock ${lockKey}:`, err);
  }
}

/**
 * Claims an API Idempotency-Key atomically.
 * - { status: "CLAIMED" }: proceed with executing the mutation
 * - { status: "IN_PROGRESS" }: duplicate concurrent request while first is still running (return 409)
 * - { status: "REPLAY", httpStatus, body }: return the cached original response
 */
export async function claimIdempotencyKey(
  scope: string,
  key: string,
  ttlSeconds = DEFAULT_IDEMPOTENCY_TTL_SECONDS
): Promise<
  | { status: "CLAIMED"; storageKey: string }
  | { status: "IN_PROGRESS" }
  | { status: "REPLAY"; httpStatus: number; body: unknown }
> {
  const storageKey = `idem:${scope}:${key}`;
  if (process.env.NODE_ENV === "test") {
    return { status: "CLAIMED", storageKey };
  }

  const initialRecord: IdempotencyRecord = {
    status: "IN_PROGRESS",
    createdAt: Date.now(),
  };

  try {
    const setRes = await redis.set(storageKey, JSON.stringify(initialRecord), {
      nx: true,
      ex: 60, // Short lock TTL while request is in-flight
    });

    if (setRes === "OK") {
      return { status: "CLAIMED", storageKey };
    }

    const existingRaw = await redis.get<string | IdempotencyRecord>(storageKey);
    if (!existingRaw) {
      return { status: "CLAIMED", storageKey };
    }

    const existing: IdempotencyRecord =
      typeof existingRaw === "string" ? JSON.parse(existingRaw) : existingRaw;

    if (existing.status === "COMPLETED" && existing.body !== undefined) {
      return {
        status: "REPLAY",
        httpStatus: existing.httpStatus || 200,
        body: existing.body,
      };
    }

    return { status: "IN_PROGRESS" };
  } catch (err) {
    console.warn(`[Idempotency] Fallback on Redis error for ${storageKey}:`, err);
    return { status: "CLAIMED", storageKey };
  }
}

export async function completeIdempotencyKey(
  storageKey: string,
  httpStatus: number,
  body: unknown,
  ttlSeconds = DEFAULT_IDEMPOTENCY_TTL_SECONDS
): Promise<void> {
  if (!storageKey || process.env.NODE_ENV === "test") return;
  try {
    const record: IdempotencyRecord = {
      status: "COMPLETED",
      httpStatus,
      body,
      createdAt: Date.now(),
    };
    await redis.set(storageKey, JSON.stringify(record), { ex: ttlSeconds });
  } catch (err) {
    console.warn(`[Idempotency] Failed to store completed response for ${storageKey}:`, err);
  }
}

export async function releaseIdempotencyKey(storageKey: string): Promise<void> {
  if (!storageKey || process.env.NODE_ENV === "test") return;
  try {
    await redis.del(storageKey);
  } catch (err) {
    console.warn(`[Idempotency] Failed to release idempotency key ${storageKey}:`, err);
  }
}
