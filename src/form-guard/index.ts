/**
 * Bot protection for every public form (server side). Rule: app-dev
 * .claude/rules/public-forms.md, owner "Đồng ý" 2026-11-18. Ported from the
 * app scaffold (templates/app-scaffold/src/lib/form-guard.ts.template) with
 * everything app-specific injected: policies, counter store, stamp secret,
 * client IP header, Turnstile keys, environment, fetch, clock and logger.
 *
 * Why: one of the owner's apps opened signup with only a per-IP limit;
 * between 2026-11-04 and 2026-11-17 bots paced under it, created 137
 * unverified accounts and made the app send about 270 emails to people who
 * never signed up ("subscription bombing"). An IP limit alone does not stop a
 * bot that rotates IPs and goes slowly.
 *
 * Layers, in this order (cheap first; nothing a bot can trigger without
 * passing the captcha counts against a real person's email quota):
 *   1. honeypot field filled        -> fake success (no row, no email)
 *   2. form filled faster than a person, by a signed render stamp
 *                                    -> fake success; missing or forged stamp -> 400
 *   3. per-IP limit                  -> 429
 *   4. Cloudflare Turnstile, verified with siteverify (the widget alone does
 *      not protect a form: Cloudflare server-side validation doc, read
 *      2026-11-18). The answer's `action` must equal the form id (or the
 *      widget's form) and its `hostname` must be one of
 *      expectedTurnstileHostnames(): the host of the app URL and its www (or
 *      bare) twin, plus localhost outside production. Rejected -> 400. Keys
 *      missing, Cloudflare's always-pass test secret, or the app URL unset or
 *      not a URL, in production -> 503 and an error log, checked before the
 *      token and the outage probe. Cloudflare unreachable, 5xx or
 *      internal-error -> proceed DEGRADED (owner's exception, 2026-11-18: a
 *      Cloudflare outage must not lock real people out; the other layers still
 *      apply and a warning is logged).
 *   5. per-email limit, on the normalized address (gmail dots and +tags
 *      removed) -> 429
 *
 * Usage (the app wires it once, e.g. src/lib/form-guard.ts):
 *
 *   export const formGuard = createFormGuard({
 *     policies: FORM_POLICIES,
 *     store: createSqlCounterStore((sql, params) => prisma.$queryRawUnsafe(sql, ...params)),
 *     stampSecret: () => process.env.FORM_STAMP_SECRET?.trim() || process.env.AUTH_SECRET || '',
 *     clientIp: (h) => clientIp(h, 'do-connecting-ip'),
 *     // Written out in the app so Next.js can inline the NEXT_PUBLIC_ values at
 *     // build time; the package's own defaults read process.env by name at run
 *     // time, which misses a value that exists only during the build.
 *     turnstile: {
 *       secretKey: () => process.env.TURNSTILE_SECRET_KEY,
 *       siteKey: () => process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY,
 *       appUrl: () => process.env.NEXT_PUBLIC_APP_URL,
 *     },
 *   });
 *
 *   const guard = await formGuard.guardPublicForm({ form: 'signup', fields: formData, headers: await headers(), email });
 *   if (guard.action === 'fake-success') return SAME_ANSWER_AS_A_REAL_SUBMIT;
 *   if (guard.action === 'reject') return { error: guard.message, status: guard.status };
 *
 * Server only: node:crypto; no next/*, react or prisma import. The package
 * ships no policy and no default number (app-dev "No Uniform Caps Across
 * Sites", owner 2026-11-03).
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { HONEYPOT_FIELD, STAMP_FIELD, TURNSTILE_FIELD } from './fields.js';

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
export type SqlRunner = (sql: string, params: [string, number]) => Promise<Array<{ count: number | string | bigint }>>;

export type GuardReject = {
  action: 'reject';
  status: 400 | 429 | 503;
  reason: 'stamp' | 'captcha' | 'rate-ip' | 'rate-email' | 'misconfigured';
  /** English default; map `reason` to the app's own wording where the form shows it. */
  message: string;
};

export type GuardResult =
  | { action: 'proceed'; degraded: boolean }
  | { action: 'fake-success'; reason: 'honeypot' | 'too-fast' }
  | GuardReject;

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

export type CaptchaResult =
  | { ok: true; degraded: boolean }
  | { ok: false; reason: 'rejected' | 'misconfigured' };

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
  verifyTurnstile(token: unknown, opts: { ip: string; action: string; form: string }): Promise<CaptchaResult>;
  /** What GET /api/form-stamp?form=<id> answers: 404 for a form with no policy, else { stamp } with Cache-Control no-store. */
  stampResponse(req: Request): Response;
}

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
const SITEVERIFY_TIMEOUT_MS = 5000;
/** Cloudflare: a token is at most 2048 characters (server-side validation doc). */
const MAX_TOKEN_LENGTH = 2048;
/**
 * A stamp older than this is a stale tab; the person reloads. Technical bound,
 * not policy. A stamp is not single-use: a bot that fetches one and waits can
 * reuse it, so fill time only stops naive bots; Turnstile tokens (single-use)
 * and the per-email limit carry the weight.
 */
const MAX_STAMP_AGE_SECONDS = 24 * 60 * 60;
/** Cloudflare's dummy secrets (Turnstile testing doc): 1x always passes, 2x fails, 3x "already spent". */
const TEST_SECRET_PATTERN = /^[123]x0{20,}A+$/;

export const GUARD_MESSAGES: Readonly<Record<GuardReject['reason'], string>> = Object.freeze({
  stamp: 'This form has expired. Reload the page and try again.',
  captcha: 'We could not confirm you are a person. Complete the check and try again.',
  'rate-ip': 'Too many attempts from this network. Try again later.',
  'rate-email': 'Too many attempts for this email address. Try again later.',
  misconfigured: 'This form is temporarily unavailable. Try again later.',
});

function reject(status: GuardReject['status'], reason: GuardReject['reason']): GuardReject {
  return { action: 'reject', status, reason, message: GUARD_MESSAGES[reason] };
}

function hasOwnPolicy(policies: FormPolicies, form: string): boolean {
  return Object.prototype.hasOwnProperty.call(policies, form);
}

function isNonBlank(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function policyFor(form: string, policies: FormPolicies): FormPolicy {
  // The form id is also the Turnstile `action`, which Cloudflare limits to 32
  // characters of letters, digits, _ and -.
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(form)) {
    throw new Error(`form-guard: form id "${form}" must be 1-32 letters, digits, _ or - (it is the Turnstile action).`);
  }
  if (!hasOwnPolicy(policies, form)) {
    throw new Error(
      `form-guard: no policy for form "${form}". Add it to src/config/form-guard-policy.ts with this app's own numbers, reason, decider and date.`,
    );
  }
  const p = policies[form];
  const windowOk = (w: LimitWindow | null | undefined): boolean =>
    w === null ||
    (!!w && Number.isInteger(w.limit) && w.limit > 0 && Number.isInteger(w.windowSeconds) && w.windowSeconds > 0);
  if (
    !p ||
    typeof p !== 'object' ||
    !(p.minFillSeconds >= 0) ||
    !p.perIp ||
    !windowOk(p.perIp) ||
    !windowOk(p.perEmail) ||
    !isNonBlank(p.reason) ||
    !isNonBlank(p.decider) ||
    typeof p.date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(p.date)
  ) {
    throw new Error(`form-guard: policy for form "${form}" is incomplete; every field needs a value.`);
  }
  return p;
}

/** Throws on the first form id or policy guardPublicForm would refuse. For tests and app start-up checks. */
export function validateFormPolicies(policies: FormPolicies): void {
  if (!policies || typeof policies !== 'object') {
    throw new TypeError('form-guard: policies must be an object of form id -> policy.');
  }
  for (const form of Object.keys(policies)) policyFor(form, policies);
}

/**
 * The address as one inbox receives it, for counting only (store the address
 * as typed). Drops +tags everywhere and dots for gmail.com / googlemail.com.
 */
export function emailLimitKey(email: string): string {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  let local = e.slice(0, at).split('+')[0];
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

/** sha256, base64url, first 32 characters: the hash inside every counter key. Never change it: live counters use it. */
export function hashLimitKey(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 32);
}

function readEnv(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] : undefined;
}

function envProduction(): boolean {
  return readEnv('NODE_ENV') === 'production';
}

/**
 * Hostnames a Turnstile token may be solved on: the host of the app URL and
 * its www twin (or bare twin), plus localhost and 127.0.0.1 outside
 * production. Empty in production when the URL is unset or invalid, which
 * verifyTurnstile treats as misconfigured. Cloudflare's server-side
 * validation doc recommends checking `hostname`, so a token solved on another
 * site sharing the widget is refused.
 */
export function expectedTurnstileHostnames(
  appUrl: string | undefined = readEnv('NEXT_PUBLIC_APP_URL'),
  production: boolean = envProduction(),
): Set<string> {
  const hosts = new Set<string>();
  if (!production) {
    hosts.add('localhost');
    hosts.add('127.0.0.1');
  }
  let host = '';
  try {
    host = appUrl ? new URL(appUrl.trim()).hostname.toLowerCase() : '';
  } catch {
    host = '';
  }
  if (host) {
    hosts.add(host);
    if (host !== 'localhost' && !/^[\d.]+$/.test(host)) {
      hosts.add(host.startsWith('www.') ? host.slice(4) : `www.${host}`);
    }
  }
  return hosts;
}

const SQL_HIT = `INSERT INTO form_rate_limit (key, count, window_start)
VALUES ($1, 1, now())
ON CONFLICT (key) DO UPDATE SET
  count = CASE
    WHEN form_rate_limit.window_start < now() - make_interval(secs => $2::int)
    THEN 1 ELSE form_rate_limit.count + 1 END,
  window_start = CASE
    WHEN form_rate_limit.window_start < now() - make_interval(secs => $2::int)
    THEN now() ELSE form_rate_limit.window_start END
RETURNING count`;

// Same "window still open" test as hit(): a row whose window_start is older
// than the window would be reset by the next hit, so it reads as 0.
const SQL_PEEK = `SELECT count FROM form_rate_limit
WHERE key = $1
  AND window_start >= now() - make_interval(secs => $2::int)`;

/**
 * Postgres counters in `form_rate_limit` (key, count, window_start), one
 * fixed-window row per key. One statement increments or resets atomically,
 * so concurrent submits cannot both read a stale count. Keys arrive hashed:
 * no raw IP or email is stored. A database error rejects, so the form fails
 * instead of skipping its limits.
 *
 *   createSqlCounterStore((sql, params) => prisma.$queryRawUnsafe(sql, ...params))
 */
export function createSqlCounterStore(run: SqlRunner): Required<CounterStore> {
  if (typeof run !== 'function') throw new TypeError('form-guard: createSqlCounterStore needs a SQL runner function.');
  const first = (rows: Array<{ count: number | string | bigint }>): number => Number(rows?.[0]?.count ?? 0);
  return {
    async hit(key: string, windowSeconds: number): Promise<number> {
      // The statement always returns its row. Anything else means the runner is
      // wired wrong (for Prisma: $executeRawUnsafe returns a number, not rows),
      // and a count read as 0 would leave every limit open.
      const rows: unknown = await run(SQL_HIT, [key, windowSeconds]);
      const count = Array.isArray(rows) && rows.length > 0 ? Number((rows[0] as { count?: unknown })?.count) : NaN;
      if (!Number.isFinite(count)) {
        throw new Error('form-guard: the counter statement returned no count. The runner must return the rows of the statement (Prisma: $queryRawUnsafe).');
      }
      return count;
    },
    async peek(key: string, windowSeconds: number): Promise<number> {
      return first(await run(SQL_PEEK, [key, windowSeconds]));
    },
  };
}

function readField(fields: FieldSource, name: string): unknown {
  return fields instanceof FormData ? fields.get(name) : fields[name];
}

export function createFormGuard(config: FormGuardConfig): FormGuard {
  if (!config || typeof config !== 'object') throw new TypeError('form-guard: createFormGuard needs a config object.');
  const { policies, store } = config;
  if (!policies || typeof policies !== 'object') throw new TypeError('form-guard: config.policies is required (the app sets its own).');
  if (!store || typeof store.hit !== 'function') throw new TypeError('form-guard: config.store must provide hit().');
  if (typeof config.stampSecret !== 'function') throw new TypeError('form-guard: config.stampSecret must be a function.');
  if (typeof config.clientIp !== 'function') throw new TypeError('form-guard: config.clientIp must be a function.');

  const turnstile = config.turnstile ?? {};
  const secretKey = turnstile.secretKey ?? ((): string | undefined => readEnv('TURNSTILE_SECRET_KEY'));
  const siteKey = turnstile.siteKey ?? ((): string | undefined => readEnv('NEXT_PUBLIC_TURNSTILE_SITE_KEY'));
  const appUrl = turnstile.appUrl ?? ((): string | undefined => readEnv('NEXT_PUBLIC_APP_URL'));
  const isProduction = (): boolean => envProduction() || (config.production?.() ?? false);
  // A store that answers with anything but a number must stop the form: `undefined > limit` is false.
  const counted = (hits: unknown, form: string): number => {
    if (typeof hits !== 'number' || !Number.isFinite(hits)) {
      throw new Error(`form-guard: the counter store returned no number for form "${form}"; the form refuses instead of skipping its limit.`);
    }
    return hits;
  };
  const clock = config.now ?? Date.now;
  const logger: FormGuardLogger = config.logger ?? {
    warn: (m: string): void => console.warn(m),
    error: (m: string): void => console.error(m),
  };
  const fetchImpl = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> =>
    (config.fetch ?? fetch)(input, init);

  function stampSecret(): string {
    const value = config.stampSecret();
    const secret = typeof value === 'string' ? value.trim() : '';
    if (!secret) throw new Error('form-guard: stampSecret() returned an empty value; set the secret that signs form stamps.');
    return secret;
  }

  function sign(form: string, ts: string): string {
    return createHmac('sha256', stampSecret()).update(`${form}.${ts}`).digest('base64url');
  }

  function hasFormPolicy(form: string): boolean {
    return hasOwnPolicy(policies, form);
  }

  function issueFormStamp(form: string, now: number = clock()): string {
    const ts = String(now);
    return `${ts}.${sign(form, ts)}`;
  }

  function checkFormStamp(
    stamp: unknown,
    form: string,
    minFillSeconds: number,
    now: number = clock(),
  ): 'ok' | 'too-fast' | 'invalid' {
    if (typeof stamp !== 'string') return 'invalid';
    const [ts, sig, extra] = stamp.split('.');
    if (!ts || !sig || extra !== undefined || !/^\d{10,16}$/.test(ts)) return 'invalid';
    const given = Buffer.from(sig);
    const expected = Buffer.from(sign(form, ts));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'invalid';
    const ageSeconds = (now - Number(ts)) / 1000;
    if (ageSeconds < 0 || ageSeconds > MAX_STAMP_AGE_SECONDS) return 'invalid';
    return ageSeconds < minFillSeconds ? 'too-fast' : 'ok';
  }

  async function cloudflareReachable(): Promise<boolean> {
    try {
      const res = await fetchImpl(TURNSTILE_SCRIPT_URL, { method: 'HEAD', signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS) });
      return res.status < 500;
    } catch {
      return false;
    }
  }

  async function verifyTurnstile(
    token: unknown,
    opts: { ip: string; action: string; form: string },
  ): Promise<CaptchaResult> {
    const secret = secretKey()?.trim();
    const site = siteKey()?.trim();
    const production = isProduction();
    if (!secret || !site) {
      if (production) {
        logger.error(`form-guard: Turnstile keys missing in production; form "${opts.form}" refuses until NEXT_PUBLIC_TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are set`);
        return { ok: false, reason: 'misconfigured' };
      }
      return { ok: true, degraded: true };
    }
    if (production && TEST_SECRET_PATTERN.test(secret)) {
      logger.error(`form-guard: TURNSTILE_SECRET_KEY is a Cloudflare test secret in production; form "${opts.form}" refuses`);
      return { ok: false, reason: 'misconfigured' };
    }
    // Checked before the token and the outage probe, like the keys: a deploy
    // without its own origin refuses even while Cloudflare is down.
    const hostnames = expectedTurnstileHostnames(appUrl(), production);
    if (hostnames.size === 0) {
      logger.error(`form-guard: NEXT_PUBLIC_APP_URL is unset or not a URL in production; form "${opts.form}" refuses because the Turnstile hostname cannot be checked`);
      return { ok: false, reason: 'misconfigured' };
    }
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      // No token is what a real person sends when Cloudflare is down, since the
      // widget cannot load either. Probe Cloudflare from the server: a bot cannot
      // make it unreachable, so this only opens during a real outage.
      if (token === undefined || token === null || token === '') {
        if (!(await cloudflareReachable())) {
          logger.warn(`form-guard: no token and Cloudflare unreachable on form "${opts.form}"; continuing on the other layers (owner exception 2026-11-18)`);
          return { ok: true, degraded: true };
        }
      }
      return { ok: false, reason: 'rejected' };
    }

    const body = new URLSearchParams({ secret, response: token, idempotency_key: randomUUID() });
    if (opts.ip !== 'unknown') body.set('remoteip', opts.ip);

    let data: {
      success?: unknown;
      action?: unknown;
      hostname?: unknown;
      'error-codes'?: unknown;
      metadata?: { result_with_testing_key?: unknown };
    };
    try {
      const res = await fetchImpl(SITEVERIFY_URL, {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
      });
      if (res.status >= 500 || res.status === 429) {
        logger.warn(`form-guard: siteverify HTTP ${res.status} on form "${opts.form}"; continuing on the other layers (owner exception 2026-11-18)`);
        return { ok: true, degraded: true };
      }
      if (!res.ok) {
        // A 4xx is our request being wrong, not an outage: refuse loudly.
        logger.error(`form-guard: siteverify HTTP ${res.status} on form "${opts.form}"; check the request`);
        return { ok: false, reason: 'misconfigured' };
      }
      data = (await res.json()) as typeof data;
    } catch (err) {
      logger.warn(`form-guard: siteverify unreachable on form "${opts.form}" (${err instanceof Error ? err.name : 'error'}); continuing on the other layers (owner exception 2026-11-18)`);
      return { ok: true, degraded: true };
    }

    if (data.success !== true) {
      const codes = Array.isArray(data['error-codes']) ? (data['error-codes'] as unknown[]) : [];
      if (codes.includes('missing-input-secret') || codes.includes('invalid-input-secret')) {
        logger.error(`form-guard: Cloudflare rejected TURNSTILE_SECRET_KEY on form "${opts.form}"`);
        return { ok: false, reason: 'misconfigured' };
      }
      if (codes.includes('internal-error')) {
        logger.warn(`form-guard: siteverify internal-error on form "${opts.form}"; continuing on the other layers (owner exception 2026-11-18)`);
        return { ok: true, degraded: true };
      }
      return { ok: false, reason: 'rejected' };
    }
    // Cloudflare's test secret answers success with no `action` and
    // metadata.result_with_testing_key: true (observed 2026-11-19 by calling
    // siteverify). Accept that only outside production, where the test secret
    // is already refused above.
    const testKeyAnswer = !production && data.metadata?.result_with_testing_key === true && data.action === undefined;
    // A token minted for another form on this site must not open this one.
    if (!testKeyAnswer && data.action !== opts.action) return { ok: false, reason: 'rejected' };
    // A token solved on another site (a copy of the form elsewhere) must not
    // open this one. The test key answers with hostname "example.com", so it is
    // exempt like the action.
    if (!testKeyAnswer) {
      const solvedOn = typeof data.hostname === 'string' ? data.hostname.toLowerCase() : '';
      if (!hostnames.has(solvedOn)) {
        logger.warn(`form-guard: token for form "${opts.form}" was solved on "${solvedOn}", not on ${[...hostnames].join(', ')} (NEXT_PUBLIC_APP_URL); refused`);
        return { ok: false, reason: 'rejected' };
      }
    }
    return { ok: true, degraded: false };
  }

  async function guardPublicForm(input: GuardInput): Promise<GuardResult> {
    const policy = policyFor(input.form, policies);
    // The widget's form must be a known form too (same id rules), so a caller
    // cannot point the stamp and Turnstile checks at an arbitrary action.
    const widget = input.widgetForm ?? input.form;
    if (widget !== input.form) policyFor(widget, policies);
    const now = clock();

    const honeypot = readField(input.fields, HONEYPOT_FIELD);
    if (typeof honeypot === 'string' && honeypot.trim().length > 0) {
      return { action: 'fake-success', reason: 'honeypot' };
    }

    const stamp = checkFormStamp(readField(input.fields, STAMP_FIELD), widget, policy.minFillSeconds, now);
    if (stamp === 'too-fast') return { action: 'fake-success', reason: 'too-fast' };
    if (stamp === 'invalid') return reject(400, 'stamp');

    const ip = config.clientIp(input.headers);
    const ipHits = counted(await store.hit(`form:${input.form}:ip:${hashLimitKey(ip)}`, policy.perIp.windowSeconds), input.form);
    if (ipHits > policy.perIp.limit) return reject(429, 'rate-ip');

    const captcha = await verifyTurnstile(readField(input.fields, TURNSTILE_FIELD), { ip, action: widget, form: input.form });
    if (!captcha.ok) return captcha.reason === 'misconfigured' ? reject(503, 'misconfigured') : reject(400, 'captcha');

    if (policy.perEmail) {
      if (!input.email) {
        throw new Error(`form-guard: form "${input.form}" has a perEmail policy but no email was passed to guardPublicForm.`);
      }
      const emailHits = counted(
        await store.hit(`form:${input.form}:email:${hashLimitKey(emailLimitKey(input.email))}`, policy.perEmail.windowSeconds),
        input.form,
      );
      if (emailHits > policy.perEmail.limit) return reject(429, 'rate-email');
    }

    return { action: 'proceed', degraded: captcha.degraded };
  }

  function stampResponse(req: Request): Response {
    const form = new URL(req.url).searchParams.get('form') ?? '';
    if (!hasFormPolicy(form)) {
      return new Response(JSON.stringify({ error: 'Unknown form' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ stamp: issueFormStamp(form) }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  return { guardPublicForm, hasFormPolicy, issueFormStamp, checkFormStamp, verifyTurnstile, stampResponse };
}
