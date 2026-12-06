export interface RateLimiterDefinition {
  limit: number;
  window: string;
}

/**
 * Optional behaviour, all opt-in: a call without options behaves exactly as
 * v2.3.x did.
 */
export interface RateLimitOptions {
  /**
   * What a check answers when the limit cannot be counted: Upstash is not
   * configured, the limiter name is not in the definitions, or the limiter
   * throws (Redis unreachable).
   *
   * - 'allow' (default, the v2.3.x behaviour): the request passes; a throwing
   *   limiter still throws.
   * - 'refuse': the check returns a 503 response and logs an error (also when
   *   the limiters cannot be built, the client id reader throws, or Upstash
   *   reports a timeout, which it otherwise answers as a pass), so a
   *   deploy that forgot the Upstash env cannot run with its limits silently
   *   off. The app decides when, e.g.
   *   `process.env.NODE_ENV === 'production' ? 'refuse' : 'allow'`.
   */
  whenUnavailable?: 'allow' | 'refuse';
  /**
   * Reads the identifier a limit is counted on. Default (the v2.3.x
   * behaviour): the first x-forwarded-for entry, then x-real-ip, then
   * 'anonymous'. A client can forge that entry unless the platform overwrites
   * it, and on DigitalOcean App Platform it can be an address every visitor
   * shares - pass a reader built on `clientIp` from `@aquaminh/app-core/client-ip`
   * with the platform's own header.
   */
  getClientId?: (request: NextRequestLike) => string;
  /**
   * Pass `false` to switch off @upstash/ratelimit's in-memory map of blocked
   * identifiers (it lives as long as the process). Left out, Upstash's own
   * default applies.
   */
  ephemeralCache?: false;
  /**
   * Builds the limiter for one definition instead of Upstash (another store,
   * or a fake in tests). When given, the Upstash env is not read.
   */
  createLimiter?: (name: string, definition: RateLimiterDefinition) => RateLimiterLike;
}

interface RateLimitResult {
  rateLimiters: Record<string, RateLimiterLike | null>;
  checkRateLimit: (request: NextRequestLike, type: string) => Promise<RateLimitResponse | null>;
  getClientId: (request: NextRequestLike) => string;
  withRateLimit: (type: string) => (request: NextRequestLike) => Promise<RateLimitResponse | null>;
}

/**
 * Create rate limiters backed by Upstash Redis.
 *
 * Reads UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN from env.
 * When Redis is not configured, all checks pass unless
 * `options.whenUnavailable` is 'refuse' (see RateLimitOptions): passing
 * everything is right for local development and wrong for a production deploy
 * that forgot its env, and only the app knows which one it is.
 *
 * @param definitions - Map of limiter name to { limit, window } config.
 *   Example: { auth: { limit: 5, window: '1 m' }, api: { limit: 60, window: '1 m' } }
 *   The numbers are the app's policy; this package ships none.
 * @param options - Opt-in behaviour; see RateLimitOptions.
 */
export function createRateLimiters(
  definitions: Record<string, RateLimiterDefinition>,
  options: RateLimitOptions = {}
): RateLimitResult {
  const isRedisConfigured =
    !!process.env.UPSTASH_REDIS_REST_URL && !!process.env.UPSTASH_REDIS_REST_TOKEN;
  const refuse = options.whenUnavailable === 'refuse';
  const logged = new Set<string>();
  // One line per distinct cause, not one per request. The set is capped so a
  // caller that passes request-derived names cannot grow it, or the log,
  // without bound.
  function logOnce(key: string, level: 'warn' | 'error', message: string): void {
    if (logged.has(key) || logged.size >= MAX_LOGGED_CAUSES) return;
    logged.add(key);
    console[level](message);
  }

  // The map is created once and MUTATED on init so callers that grabbed the
  // reference through the getter before init still see limiters appear.
  const rateLimiters: Record<string, RateLimiterLike | null> = Object.fromEntries(
    Object.keys(definitions).map((name) => [name, null])
  );
  let initialized = false;
  let initPromise: Promise<void> | null = null;

  if (options.createLimiter) {
    for (const [name, def] of Object.entries(definitions)) {
      const limiter = options.createLimiter(name, def);
      if (!limiter || typeof limiter.limit !== 'function') {
        throw new Error(`rate-limit: createLimiter returned no limiter for "${name}"`);
      }
      rateLimiters[name] = limiter;
    }
    initialized = true;
  }

  function buildLimiters(
    Ratelimit: typeof import('@upstash/ratelimit').Ratelimit,
    Redis: typeof import('@upstash/redis').Redis
  ): void {
    const redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    });

    for (const [name, def] of Object.entries(definitions)) {
      rateLimiters[name] = new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(def.limit, def.window as Parameters<typeof Ratelimit.slidingWindow>[1]),
        prefix: `ratelimit:${name}`,
        ...(options.ephemeralCache === false ? { ephemeralCache: false as const } : {}),
      });
    }
    initialized = true;
  }

  // Async path: works in both dist formats (the ESM build has no require()).
  // Memoized so concurrent first requests share one import.
  function init(): Promise<void> {
    initPromise ??= (async () => {
      if (initialized) return;
      if (!isRedisConfigured) {
        initialized = true;
        return;
      }
      const [{ Ratelimit }, { Redis }] = await Promise.all([
        import('@upstash/ratelimit'),
        import('@upstash/redis'),
      ]);
      if (!initialized) buildLimiters(Ratelimit, Redis);
    })().catch((error: unknown) => {
      // Not memoized: the next check tries again instead of failing forever
      // on one transient import or construction error.
      initPromise = null;
      throw error;
    });
    return initPromise;
  }

  // Sync path for the `rateLimiters` getter, which predates the async init and
  // is consumed at module scope (zeebrar re-exports it). Only possible where
  // require exists: the CJS build and bundlers that shim require. Pure Node
  // ESM falls back to priming asynchronously - the mutated map fills in once
  // the import resolves; checkRateLimit() is the reliable path there.
  function initSync(): void {
    if (initialized) return;
    if (!isRedisConfigured) {
      initialized = true;
      return;
    }
    if (typeof require !== 'function') {
      void init();
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Ratelimit } = require('@upstash/ratelimit') as typeof import('@upstash/ratelimit');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Redis } = require('@upstash/redis') as typeof import('@upstash/redis');
    buildLimiters(Ratelimit, Redis);
  }

  function getClientId(request: NextRequestLike): string {
    if (options.getClientId) return options.getClientId(request) || 'unknown';
    const forwarded = request.headers.get('x-forwarded-for');
    const ip =
      forwarded?.split(',')[0]?.trim() ||
      request.headers.get('x-real-ip') ||
      'anonymous';
    return ip;
  }

  async function checkRateLimit(
    request: NextRequestLike,
    type: string
  ): Promise<RateLimitResponse | null> {
    // Printable, bounded form of the name for log lines.
    const shown = type.slice(0, 64).replace(/[^\w:.-]/g, '?');
    try {
      await init();
    } catch (error) {
      if (!refuse) throw error;
      console.error(`rate-limit: the limiters could not be built; "${shown}" refuses the request`, error);
      return unavailable();
    }
    const limiter = Object.prototype.hasOwnProperty.call(rateLimiters, type)
      ? rateLimiters[type]
      : undefined;

    if (!limiter) {
      const cause =
        limiter === undefined
          ? `limiter "${shown}" is not in the definitions`
          : 'UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set';
      if (refuse) {
        logOnce(`refuse:${type}`, 'error', `rate-limit: ${cause}; "${shown}" refuses every request until that is fixed`);
        return unavailable();
      }
      // The default keeps passing the request (v2.3.x behaviour). Say so once
      // where it matters: an unknown name is a bug anywhere, a missing env is
      // expected in local development.
      if (limiter === undefined || process.env.NODE_ENV === 'production') {
        logOnce(`allow:${type}`, 'warn', `rate-limit: ${cause}; "${shown}" lets every request through (set whenUnavailable: 'refuse' to refuse instead)`);
      }
      return null;
    }

    let result: Awaited<ReturnType<RateLimiterLike['limit']>>;
    try {
      result = await limiter.limit(getClientId(request));
    } catch (error) {
      if (!refuse) throw error;
      console.error(`rate-limit: limiter "${shown}" failed; the request is refused`, error);
      return unavailable();
    }
    // @upstash/ratelimit answers success with reason 'timeout' when Redis did
    // not reply in time (its `timeout` option, 5 s unless set): the request
    // was not counted.
    if (refuse && result.success && result.reason === 'timeout') {
      console.error(`rate-limit: limiter "${shown}" timed out; the request is refused`);
      return unavailable();
    }

    if (!result.success) {
      return {
        body: {
          error: 'Too many requests',
          message: 'Please try again later',
          retryAfter: Math.ceil((result.reset - Date.now()) / 1000),
        },
        status: 429,
        headers: {
          'X-RateLimit-Limit': result.limit.toString(),
          'X-RateLimit-Remaining': result.remaining.toString(),
          'X-RateLimit-Reset': result.reset.toString(),
          'Retry-After': Math.ceil((result.reset - Date.now()) / 1000).toString(),
        },
      };
    }

    return null;
  }

  function unavailable(): RateLimitResponse {
    return {
      body: {
        error: 'Service unavailable',
        message: 'Please try again later',
        retryAfter: 0,
      },
      status: 503,
      headers: {},
    };
  }

  function withRateLimit(type: string) {
    return async function rateLimit(request: NextRequestLike): Promise<RateLimitResponse | null> {
      return checkRateLimit(request, type);
    };
  }

  return {
    get rateLimiters() {
      initSync();
      return rateLimiters;
    },
    checkRateLimit,
    getClientId,
    withRateLimit,
  };
}

const MAX_LOGGED_CAUSES = 100;

// Minimal interfaces to avoid hard dependency on next/server types
export interface NextRequestLike {
  headers: { get(name: string): string | null };
}

export interface RateLimiterLike {
  limit(identifier: string): Promise<{
    success: boolean;
    limit: number;
    remaining: number;
    reset: number;
    /** @upstash/ratelimit sets 'timeout' when the request was let through uncounted. */
    reason?: string;
  }>;
}

export interface RateLimitResponse {
  body: {
    error: string;
    message: string;
    /** Seconds until the window resets (429); 0 on a 503. */
    retryAfter: number;
  };
  /** 429: over the limit. 503: only with `whenUnavailable: 'refuse'`. */
  status: 429 | 503;
  headers: Record<string, string>;
}
