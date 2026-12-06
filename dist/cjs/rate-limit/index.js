"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.createRateLimiters = createRateLimiters;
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
function createRateLimiters(definitions, options = {}) {
    const isRedisConfigured = !!process.env.UPSTASH_REDIS_REST_URL && !!process.env.UPSTASH_REDIS_REST_TOKEN;
    const refuse = options.whenUnavailable === 'refuse';
    const logged = new Set();
    // One line per distinct cause, not one per request. The set is capped so a
    // caller that passes request-derived names cannot grow it, or the log,
    // without bound.
    function logOnce(key, level, message) {
        if (logged.has(key) || logged.size >= MAX_LOGGED_CAUSES)
            return;
        logged.add(key);
        console[level](message);
    }
    // The map is created once and MUTATED on init so callers that grabbed the
    // reference through the getter before init still see limiters appear.
    const rateLimiters = Object.fromEntries(Object.keys(definitions).map((name) => [name, null]));
    let initialized = false;
    let initPromise = null;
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
    function buildLimiters(Ratelimit, Redis) {
        const redis = new Redis({
            url: process.env.UPSTASH_REDIS_REST_URL,
            token: process.env.UPSTASH_REDIS_REST_TOKEN,
        });
        for (const [name, def] of Object.entries(definitions)) {
            rateLimiters[name] = new Ratelimit({
                redis,
                limiter: Ratelimit.slidingWindow(def.limit, def.window),
                prefix: `ratelimit:${name}`,
                ...(options.ephemeralCache === false ? { ephemeralCache: false } : {}),
            });
        }
        initialized = true;
    }
    // Async path: works in both dist formats (the ESM build has no require()).
    // Memoized so concurrent first requests share one import.
    function init() {
        initPromise ??= (async () => {
            if (initialized)
                return;
            if (!isRedisConfigured) {
                initialized = true;
                return;
            }
            const [{ Ratelimit }, { Redis }] = await Promise.all([
                Promise.resolve().then(() => __importStar(require('@upstash/ratelimit'))),
                Promise.resolve().then(() => __importStar(require('@upstash/redis'))),
            ]);
            if (!initialized)
                buildLimiters(Ratelimit, Redis);
        })().catch((error) => {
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
    function initSync() {
        if (initialized)
            return;
        if (!isRedisConfigured) {
            initialized = true;
            return;
        }
        if (typeof require !== 'function') {
            void init();
            return;
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Ratelimit } = require('@upstash/ratelimit');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Redis } = require('@upstash/redis');
        buildLimiters(Ratelimit, Redis);
    }
    function getClientId(request) {
        if (options.getClientId)
            return options.getClientId(request) || 'unknown';
        const forwarded = request.headers.get('x-forwarded-for');
        const ip = forwarded?.split(',')[0]?.trim() ||
            request.headers.get('x-real-ip') ||
            'anonymous';
        return ip;
    }
    async function checkRateLimit(request, type) {
        // Printable, bounded form of the name for log lines.
        const shown = type.slice(0, 64).replace(/[^\w:.-]/g, '?');
        try {
            await init();
        }
        catch (error) {
            if (!refuse)
                throw error;
            console.error(`rate-limit: the limiters could not be built; "${shown}" refuses the request`, error);
            return unavailable();
        }
        const limiter = Object.prototype.hasOwnProperty.call(rateLimiters, type)
            ? rateLimiters[type]
            : undefined;
        if (!limiter) {
            const cause = limiter === undefined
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
        let result;
        try {
            result = await limiter.limit(getClientId(request));
        }
        catch (error) {
            if (!refuse)
                throw error;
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
    function unavailable() {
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
    function withRateLimit(type) {
        return async function rateLimit(request) {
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
