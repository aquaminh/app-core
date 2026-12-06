/**
 * Unified cron authentication for all scheduled routes.
 *
 * Supports two auth methods:
 *   1. Bearer token (GET) — for manual testing and simple cron callers
 *   2. QStash signature (POST) — for Upstash QStash scheduled jobs
 *
 * Reads CRON_SECRET, QSTASH_CURRENT_SIGNING_KEY, QSTASH_NEXT_SIGNING_KEY from env.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

export interface CronAuthResult {
  authorized: boolean;
  method: 'bearer' | 'qstash' | 'none';
}

// Minimal interface to avoid hard dependency on next/server
interface RequestLike {
  headers: { get(name: string): string | null };
}

let _receiverPromise: Promise<ReceiverLike | null> | null = null;

// Memoized so concurrent first requests share one import - otherwise a second
// cold-start QStash call could observe a half-initialized state and 401 a
// validly-signed request.
function getReceiver(): Promise<ReceiverLike | null> {
  _receiverPromise ??= (async () => {
    if (!process.env.QSTASH_CURRENT_SIGNING_KEY || !process.env.QSTASH_NEXT_SIGNING_KEY) {
      return null;
    }

    // Dynamic import keeps @upstash/qstash an optional peer AND works in pure
    // Node ESM - this dist is ESM, where a bare require() is a ReferenceError
    // outside bundlers that shim it.
    const { Receiver } = await import('@upstash/qstash');
    return new Receiver({
      currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
      nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY,
    }) as unknown as ReceiverLike;
  })();
  return _receiverPromise;
}

let _warnedMissingSecret = false;

/**
 * Constant-time string compare. Both sides are hashed with SHA-256 first, so
 * the buffers always have the same length and the compare leaks neither the
 * secret nor its length (a length check before timingSafeEqual returns early
 * and tells a caller how long the secret is).
 */
function safeEqual(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a).digest();
  const digestB = createHash('sha256').update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

export async function verifyCronAuth(
  request: RequestLike,
  body?: string
): Promise<CronAuthResult> {
  // Method 1: Bearer token (typically GET requests or manual calls).
  // Guard against an unset CRON_SECRET — without it, the literal header
  // "Bearer undefined" would authenticate on any deployment missing the env var.
  // A secret of only blanks is no secret: without the trim, `Bearer` followed by
  // the same blanks would be accepted (review of 2.3.0, 2026-12-06).
  const cronSecret = process.env.CRON_SECRET?.trim() ? process.env.CRON_SECRET : undefined;
  if (!cronSecret && !_warnedMissingSecret) {
    _warnedMissingSecret = true;
    // Misconfiguration, not an auth failure: name the env var so a deployment
    // missing it doesn't 401 every cron route with no pointer to the cause.
    console.warn('[app-core/cron] CRON_SECRET is not set - Bearer cron auth is disabled');
  }
  const authHeader = request.headers.get('authorization');
  if (cronSecret && authHeader && safeEqual(authHeader, `Bearer ${cronSecret}`)) {
    return { authorized: true, method: 'bearer' };
  }

  // Method 2: QStash signature (POST requests from Upstash)
  try {
    const receiver = await getReceiver();
    if (receiver) {
      const signature = request.headers.get('upstash-signature');
      if (signature) {
        const isValid = await receiver.verify({
          signature,
          body: body ?? '',
        });
        if (isValid) {
          return { authorized: true, method: 'qstash' };
        }
      }
    }
  } catch {
    // Import or signature verification failed — fall through to unauthorized
  }

  return { authorized: false, method: 'none' };
}

interface ReceiverLike {
  verify(params: { signature: string; body: string }): Promise<boolean>;
}
