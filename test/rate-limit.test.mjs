import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { createRateLimiters } = await import('../dist/rate-limit/index.js');

const req = (headers = {}) => ({
  headers: { get: (n) => headers[n.toLowerCase()] ?? null },
});

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function captureLogs(fn) {
  const logs = { warn: [], error: [] };
  const original = { warn: console.warn, error: console.error };
  console.warn = (...args) => logs.warn.push(args.map(String).join(' '));
  console.error = (...args) => logs.error.push(args.map(String).join(' '));
  return Promise.resolve()
    .then(fn)
    .then((value) => ({ value, logs }))
    .finally(() => {
      console.warn = original.warn;
      console.error = original.error;
    });
}

const NO_UPSTASH = { UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined };
const DEFS = { auth: { limit: 5, window: '1 m' } };

/** A limiter that records the identifiers it saw and answers from a queue. */
function fakeLimiter(answers) {
  const seen = [];
  return {
    seen,
    limit: async (id) => {
      seen.push(id);
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
const PASS = { success: true, limit: 5, remaining: 4, reset: Date.now() + 60_000 };
const BLOCK = { success: false, limit: 5, remaining: 0, reset: Date.now() + 30_000 };

test('default without Upstash: every request passes, silently outside production', () =>
  withEnv({ ...NO_UPSTASH, NODE_ENV: 'development' }, async () => {
    const { value, logs } = await captureLogs(async () => {
      const rl = createRateLimiters(DEFS);
      return [await rl.checkRateLimit(req(), 'auth'), await rl.checkRateLimit(req(), 'auth')];
    });
    assert.deepEqual(value, [null, null]);
    assert.equal(logs.warn.length + logs.error.length, 0);
  }));

test('default without Upstash in production: still passes (v2.3.x behaviour) but says so once', () =>
  withEnv({ ...NO_UPSTASH, NODE_ENV: 'production' }, async () => {
    const { value, logs } = await captureLogs(async () => {
      const rl = createRateLimiters(DEFS);
      return [await rl.checkRateLimit(req(), 'auth'), await rl.checkRateLimit(req(), 'auth')];
    });
    assert.deepEqual(value, [null, null]);
    assert.equal(logs.warn.length, 1);
    assert.match(logs.warn[0], /lets every request through/);
  }));

test("whenUnavailable 'refuse' without Upstash: 503, one error line for many requests", () =>
  withEnv(NO_UPSTASH, async () => {
    const { value, logs } = await captureLogs(async () => {
      const rl = createRateLimiters(DEFS, { whenUnavailable: 'refuse' });
      const out = [];
      for (let i = 0; i < 3; i++) out.push(await rl.checkRateLimit(req(), 'auth'));
      return out;
    });
    for (const r of value) {
      assert.equal(r.status, 503);
      assert.equal(r.body.error, 'Service unavailable');
      assert.deepEqual(r.headers, {});
    }
    assert.equal(logs.error.length, 1);
    assert.match(logs.error[0], /UPSTASH_REDIS_REST_URL/);
    assert.doesNotMatch(logs.error[0], /https?:\/\//);
  }));

test('a limiter name that is not defined: passes with a warning by default, refused under refuse', () =>
  withEnv(NO_UPSTASH, async () => {
    for (const name of ['nope', 'constructor', 'toString', '__proto__']) {
      const limiter = fakeLimiter([PASS]);
      const open = await captureLogs(() =>
        createRateLimiters(DEFS, { createLimiter: () => limiter }).checkRateLimit(req(), name)
      );
      assert.equal(open.value, null, name);
      assert.equal(open.logs.warn.length, 1, name);
      assert.match(open.logs.warn[0], /not in the definitions/);

      const closed = await captureLogs(() =>
        createRateLimiters(DEFS, { createLimiter: () => limiter, whenUnavailable: 'refuse' }).checkRateLimit(req(), name)
      );
      assert.equal(closed.value.status, 503, name);
      assert.equal(limiter.seen.length, 0, name);
    }
  }));

test('createLimiter: a passing request returns null, a blocked one 429 with the headers', async () => {
  const limiter = fakeLimiter([PASS, BLOCK]);
  const rl = createRateLimiters(DEFS, { createLimiter: () => limiter });
  assert.equal(await rl.checkRateLimit(req(), 'auth'), null);
  const blocked = await rl.checkRateLimit(req(), 'auth');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers['X-RateLimit-Limit'], '5');
  assert.equal(blocked.headers['X-RateLimit-Remaining'], '0');
  assert.ok(Number(blocked.headers['Retry-After']) > 0);
  assert.ok(blocked.body.retryAfter > 0);
});

test('createLimiter gets each name with its definition, and the Upstash env is not needed', () =>
  withEnv(NO_UPSTASH, async () => {
    const built = [];
    const rl = createRateLimiters(
      { auth: { limit: 5, window: '1 m' }, api: { limit: 60, window: '1 m' } },
      { createLimiter: (name, def) => (built.push([name, def.limit, def.window]), fakeLimiter([BLOCK])) }
    );
    assert.deepEqual(built, [['auth', 5, '1 m'], ['api', 60, '1 m']]);
    assert.equal((await rl.checkRateLimit(req(), 'api')).status, 429);
    assert.ok(rl.rateLimiters.auth);
  }));

test('client id: default is the first x-forwarded-for entry, then x-real-ip, then anonymous', async () => {
  const limiter = fakeLimiter([PASS]);
  const rl = createRateLimiters(DEFS, { createLimiter: () => limiter });
  await rl.checkRateLimit(req({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }), 'auth');
  await rl.checkRateLimit(req({ 'x-real-ip': '3.3.3.3' }), 'auth');
  await rl.checkRateLimit(req(), 'auth');
  assert.deepEqual(limiter.seen, ['1.1.1.1', '3.3.3.3', 'anonymous']);
});

test('client id: getClientId replaces the default, so a forged x-forwarded-for is not the key', async () => {
  const limiter = fakeLimiter([PASS]);
  const rl = createRateLimiters(DEFS, {
    createLimiter: () => limiter,
    getClientId: (r) => r.headers.get('do-connecting-ip') ?? '',
  });
  await rl.checkRateLimit(req({ 'x-forwarded-for': '6.6.6.6', 'do-connecting-ip': '9.9.9.9' }), 'auth');
  await rl.checkRateLimit(req({ 'x-forwarded-for': '6.6.6.6' }), 'auth');
  assert.deepEqual(limiter.seen, ['9.9.9.9', 'unknown']);
  assert.equal(rl.getClientId(req({ 'do-connecting-ip': '9.9.9.9' })), '9.9.9.9');
});

test('a limiter that throws: the error propagates by default, 503 under refuse', async () => {
  const boom = new Error('redis down');
  await assert.rejects(
    createRateLimiters(DEFS, { createLimiter: () => fakeLimiter([boom]) }).checkRateLimit(req(), 'auth'),
    /redis down/
  );
  const { value, logs } = await captureLogs(() =>
    createRateLimiters(DEFS, {
      createLimiter: () => fakeLimiter([boom]),
      whenUnavailable: 'refuse',
    }).checkRateLimit(req(), 'auth')
  );
  assert.equal(value.status, 503);
  assert.equal(logs.error.length, 1);
});

test('withRateLimit(type) is checkRateLimit bound to the type', async () => {
  const rl = createRateLimiters(DEFS, { createLimiter: () => fakeLimiter([BLOCK]) });
  assert.equal((await rl.withRateLimit('auth')(req())).status, 429);
});

const UPSTASH = { UPSTASH_REDIS_REST_URL: 'https://example.invalid', UPSTASH_REDIS_REST_TOKEN: 'test-token' };

test('CommonJS build: the rateLimiters getter builds the Upstash limiters synchronously', () =>
  withEnv(UPSTASH, async () => {
    const cjs = createRequire(import.meta.url)('../dist/cjs/rate-limit/index.js');
    const rl = cjs.createRateLimiters(DEFS);
    assert.equal(typeof rl.rateLimiters.auth.limit, 'function');
    assert.equal(await cjs.createRateLimiters(DEFS, { createLimiter: () => fakeLimiter([BLOCK]) }).checkRateLimit(req(), 'auth').then((r) => r.status), 429);
  }));

test('ephemeralCache: false reaches @upstash/ratelimit; left out, Upstash keeps its own map', () =>
  withEnv(UPSTASH, async () => {
    // The CommonJS build constructs the limiters inside the getter, so this
    // reads the result without waiting on a dynamic import.
    const cjs = createRequire(import.meta.url)('../dist/cjs/rate-limit/index.js');
    const cacheOf = (options) => cjs.createRateLimiters(DEFS, options).rateLimiters.auth.ctx.cache;
    assert.equal(cacheOf({ ephemeralCache: false }), undefined);
    assert.ok(cacheOf({}));
  }));

test('createLimiter that returns no limiter is a configuration error at creation', () => {
  assert.throws(() => createRateLimiters(DEFS, { createLimiter: () => null }), /returned no limiter for "auth"/);
  assert.throws(() => createRateLimiters(DEFS, { createLimiter: () => undefined }), /returned no limiter/);
});

test('refuse: a client id reader that throws is a 503, not a pass; by default it propagates', async () => {
  const reader = () => {
    throw new Error('bad header');
  };
  const limiter = fakeLimiter([PASS]);
  const { value, logs } = await captureLogs(() =>
    createRateLimiters(DEFS, { createLimiter: () => limiter, getClientId: reader, whenUnavailable: 'refuse' }).checkRateLimit(req(), 'auth')
  );
  assert.equal(value.status, 503);
  assert.equal(logs.error.length, 1);
  assert.equal(limiter.seen.length, 0);
  await assert.rejects(
    createRateLimiters(DEFS, { createLimiter: () => limiter, getClientId: reader }).checkRateLimit(req(), 'auth'),
    /bad header/
  );
});

test("Upstash's timeout pass (success with reason 'timeout'): refused under refuse, passed by default", async () => {
  const timedOut = { ...PASS, reason: 'timeout' };
  const { value, logs } = await captureLogs(() =>
    createRateLimiters(DEFS, { createLimiter: () => fakeLimiter([timedOut]), whenUnavailable: 'refuse' }).checkRateLimit(req(), 'auth')
  );
  assert.equal(value.status, 503);
  assert.match(logs.error[0], /timed out/);
  assert.equal(await createRateLimiters(DEFS, { createLimiter: () => fakeLimiter([timedOut]) }).checkRateLimit(req(), 'auth'), null);
  // A counted pass under refuse stays a pass.
  assert.equal(
    await createRateLimiters(DEFS, { createLimiter: () => fakeLimiter([PASS]), whenUnavailable: 'refuse' }).checkRateLimit(req(), 'auth'),
    null
  );
});

test('limiters that cannot be built: 503 under refuse on every call, the error propagates by default', () =>
  withEnv(UPSTASH, async () => {
    const bad = { auth: { limit: 5, window: 'not a window' } };
    const { value, logs } = await captureLogs(async () => {
      const rl = createRateLimiters(bad, { whenUnavailable: 'refuse' });
      return [await rl.checkRateLimit(req(), 'auth'), await rl.checkRateLimit(req(), 'auth')];
    });
    assert.deepEqual(value.map((r) => r.status), [503, 503]);
    assert.equal(logs.error.length, 2);
    await assert.rejects(createRateLimiters(bad).checkRateLimit(req(), 'auth'));
  }));

test('log lines for unknown names are capped and the name is made printable', async () => {
  const { logs } = await captureLogs(async () => {
    const rl = createRateLimiters(DEFS, { createLimiter: () => fakeLimiter([PASS]) });
    await rl.checkRateLimit(req(), 'x\nforged line');
    for (let i = 0; i < 150; i++) await rl.checkRateLimit(req(), `name-${i}`);
  });
  assert.equal(logs.warn.length, 100);
  assert.match(logs.warn[0], /"x\?forged\?line"/);
  assert.ok(!logs.warn[0].includes('\n'));
});
