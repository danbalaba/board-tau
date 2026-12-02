"use client";

import { useCallback, useRef, useState } from "react";

function createAttemptKey(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Synchronous ref-backed submission mutex + stable per-attempt Idempotency-Key.
 * Blocks rapid double-clicks even before React re-renders disabled button state,
 * and keeps the same Idempotency-Key across slow-network retries until reset.
 */
export function useSubmitLock() {
  const lockedRef = useRef(false);
  const idempotencyKeyRef = useRef<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const getIdempotencyKey = useCallback(() => {
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = createAttemptKey();
    }
    return idempotencyKeyRef.current;
  }, []);

  const resetKey = useCallback(() => {
    idempotencyKeyRef.current = null;
  }, []);

  const runWithLock = useCallback(
    async <T>(
      fn: (idempotencyKey: string) => Promise<T>,
      options?: { keepLockedOnSuccess?: boolean; resetKeyOnSuccess?: boolean }
    ): Promise<T | undefined> => {
      if (lockedRef.current) return undefined;
      lockedRef.current = true;
      setIsSubmitting(true);

      const key = getIdempotencyKey();
      let succeeded = false;
      try {
        const result = await fn(key);
        succeeded = true;
        if (options?.resetKeyOnSuccess !== false) {
          idempotencyKeyRef.current = null;
        }
        return result;
      } finally {
        if (!succeeded || !options?.keepLockedOnSuccess) {
          lockedRef.current = false;
          setIsSubmitting(false);
        }
      }
    },
    [getIdempotencyKey]
  );

  return {
    isSubmitting,
    isLockedRef: lockedRef,
    getIdempotencyKey,
    resetKey,
    runWithLock,
  };
}
