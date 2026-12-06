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
export declare function createRateLimiters(definitions: Record<string, RateLimiterDefinition>, options?: RateLimitOptions): RateLimitResult;
export interface NextRequestLike {
    headers: {
        get(name: string): string | null;
    };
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
export {};
//# sourceMappingURL=index.d.ts.map