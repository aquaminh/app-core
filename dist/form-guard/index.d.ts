export { HONEYPOT_FIELD, STAMP_FIELD, TURNSTILE_FIELD, STAMP_ENDPOINT } from './fields.js';
export interface LimitWindow {
    limit: number;
    windowSeconds: number;
}
export interface FormPolicy {
    minFillSeconds: number;
    perIp: LimitWindow;
    /** null only for a form that takes no email address. */
    perEmail: LimitWindow | null;
    reason: string;
    decider: string;
    date: string;
}
/** Form id -> policy. The id doubles as the Turnstile action: 1-32 letters, digits, _ or -. */
export type FormPolicies = Readonly<Record<string, FormPolicy>>;
export interface CounterStore {
    /** Count one hit on `key` in a fixed window; resolves to the count including this hit. */
    hit(key: string, windowSeconds: number): Promise<number>;
    /** Read the count on `key` without charging it: 0 when there is no row or its window has closed. */
    peek?(key: string, windowSeconds: number): Promise<number>;
}
/** Runs one parameterized statement ($1 = key, $2 = window seconds) and returns its rows. */
export type SqlRunner = (sql: string, params: [string, number]) => Promise<Array<{
    count: number | string | bigint;
}>>;
export type GuardReject = {
    action: 'reject';
    status: 400 | 429 | 503;
    reason: 'stamp' | 'captcha' | 'rate-ip' | 'rate-email' | 'misconfigured';
    /** English default; map `reason` to the app's own wording where the form shows it. */
    message: string;
};
export type GuardResult = {
    action: 'proceed';
    degraded: boolean;
} | {
    action: 'fake-success';
    reason: 'honeypot' | 'too-fast';
} | GuardReject;
export type FieldSource = FormData | Record<string, unknown>;
export interface GuardInput {
    /** Form id: a key of the app's policies. */
    form: string;
    /**
     * The form whose fields component rendered the stamp and the Turnstile
     * widget, when that is not `form` itself: a second action inside one form
     * shares that form's single widget and stamp, while the policy, fill time
     * and counters stay its own. The stamp must be signed for this form and the
     * Turnstile token's action must equal it. It must have a policy too. A token
     * works once, so the caller's form resets the widget after the second
     * action. Defaults to `form`.
     */
    widgetForm?: string;
    fields: FieldSource;
    headers: Headers;
    /** The address this submit would email; omit only for forms with no email field. */
    email?: string | null;
}
export type CaptchaResult = {
    ok: true;
    degraded: boolean;
} | {
    ok: false;
    reason: 'rejected' | 'misconfigured';
};
export interface FormGuardLogger {
    warn(message: string): void;
    error(message: string): void;
}
export interface TurnstileConfig {
    /** Default: process.env.TURNSTILE_SECRET_KEY. */
    secretKey?: () => string | undefined;
    /** Default: process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY. */
    siteKey?: () => string | undefined;
    /** The app's public URL, for the hostname check. Default: process.env.NEXT_PUBLIC_APP_URL. */
    appUrl?: () => string | undefined;
}
export interface FormGuardConfig {
    policies: FormPolicies;
    store: CounterStore;
    /** Signs form stamps. Read at each use; an empty value throws. */
    stampSecret: () => string;
    /** The visitor's IP from the platform's header, e.g. `(h) => clientIp(h, 'do-connecting-ip')`. */
    clientIp: (headers: Headers) => string;
    turnstile?: TurnstileConfig;
    /**
     * Extra signal that this is production, for an app whose NODE_ENV does not
     * say so. It can only add strictness: NODE_ENV === 'production' always counts,
     * so a wrong value here cannot switch the production-only refusals off.
     */
    production?: () => boolean;
    /** Default: global fetch. */
    fetch?: typeof fetch;
    /** Epoch milliseconds. Default Date.now. */
    now?: () => number;
    /** Default console. */
    logger?: FormGuardLogger;
}
export interface FormGuard {
    guardPublicForm(input: GuardInput): Promise<GuardResult>;
    hasFormPolicy(form: string): boolean;
    /** A signed render time for `form`. */
    issueFormStamp(form: string, now?: number): string;
    checkFormStamp(stamp: unknown, form: string, minFillSeconds: number, now?: number): 'ok' | 'too-fast' | 'invalid';
    verifyTurnstile(token: unknown, opts: {
        ip: string;
        action: string;
        form: string;
    }): Promise<CaptchaResult>;
    /** What GET /api/form-stamp?form=<id> answers: 404 for a form with no policy, else { stamp } with Cache-Control no-store. */
    stampResponse(req: Request): Response;
}
export declare const GUARD_MESSAGES: Readonly<Record<GuardReject['reason'], string>>;
/** Throws on the first form id or policy guardPublicForm would refuse. For tests and app start-up checks. */
export declare function validateFormPolicies(policies: FormPolicies): void;
/**
 * The address as one inbox receives it, for counting only (store the address
 * as typed). Drops +tags everywhere and dots for gmail.com / googlemail.com.
 */
export declare function emailLimitKey(email: string): string;
/** sha256, base64url, first 32 characters: the hash inside every counter key. Never change it: live counters use it. */
export declare function hashLimitKey(value: string): string;
/**
 * Hostnames a Turnstile token may be solved on: the host of the app URL and
 * its www twin (or bare twin), plus localhost and 127.0.0.1 outside
 * production. Empty in production when the URL is unset or invalid, which
 * verifyTurnstile treats as misconfigured. Cloudflare's server-side
 * validation doc recommends checking `hostname`, so a token solved on another
 * site sharing the widget is refused.
 */
export declare function expectedTurnstileHostnames(appUrl?: string | undefined, production?: boolean): Set<string>;
/**
 * Postgres counters in `form_rate_limit` (key, count, window_start), one
 * fixed-window row per key. One statement increments or resets atomically,
 * so concurrent submits cannot both read a stale count. Keys arrive hashed:
 * no raw IP or email is stored. A database error rejects, so the form fails
 * instead of skipping its limits.
 *
 *   createSqlCounterStore((sql, params) => prisma.$queryRawUnsafe(sql, ...params))
 */
export declare function createSqlCounterStore(run: SqlRunner): Required<CounterStore>;
export declare function createFormGuard(config: FormGuardConfig): FormGuard;
//# sourceMappingURL=index.d.ts.map