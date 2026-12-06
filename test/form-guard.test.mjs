import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  createFormGuard,
  createSqlCounterStore,
  emailLimitKey,
  expectedTurnstileHostnames,
  hashLimitKey,
  validateFormPolicies,
  GUARD_MESSAGES,
} from '../dist/form-guard/index.js';
import { HONEYPOT_FIELD, STAMP_FIELD, TURNSTILE_FIELD, STAMP_ENDPOINT, readGuardFields } from '../dist/form-guard/fields.js';
import { clientIp, clientIpHeaderFor } from '../dist/client-ip/index.js';

// Test-only numbers; each app sets its own policies.
const POLICY = {
  minFillSeconds: 3,
  perIp: { limit: 5, windowSeconds: 3600 },
  perEmail: { limit: 2, windowSeconds: 86400 },
  reason: 'unit test',
  decider: 'test',
  date: '2026-11-18',
};
const POLICIES = { signup: POLICY };
const T0 = 1_800_000_000_000;
const APP_URL = 'https://app.example.org';
const STAMP_KEY = 'unit-test-stamp-key';
/** A siteverify pass for this form, solved on this app's own hostname. */
const PASS = { success: true, action: 'signup', hostname: 'app.example.org' };
const IP_HEADER = 'do-connecting-ip';

function memoryStore() {
  const counts = new Map();
  const keys = [];
  return {
    keys,
    async hit(key) {
      keys.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return n;
    },
    async peek(key) {
      return counts.get(key) ?? 0;
    },
  };
}

/** Minimal mock: records calls, answers with impl. */
function mockFn(impl) {
  const fn = async (...args) => {
    fn.calls.push(args);
    return impl(...args);
  };
  fn.calls = [];
  return fn;
}

const okFetch = (body) => mockFn(async () => new Response(JSON.stringify(body), { status: 200 }));
const downFetch = () =>
  mockFn(async () => {
    throw new TypeError('fetch failed');
  });

const silent = { warn() {}, error() {} };

/** Production by default, like the scaffold test's beforeEach. */
function guard(overrides = {}) {
  const env = {
    secretKey: 'real-looking-secret',
    siteKey: 'site-key',
    appUrl: APP_URL,
    production: true,
    ...(overrides.env ?? {}),
  };
  return createFormGuard({
    policies: overrides.policies ?? POLICIES,
    store: overrides.store ?? memoryStore(),
    stampSecret: overrides.stampSecret ?? (() => STAMP_KEY),
    clientIp: (h) => clientIp(h, IP_HEADER),
    turnstile: overrides.turnstile ?? {
      secretKey: () => env.secretKey,
      siteKey: () => env.siteKey,
      appUrl: () => env.appUrl,
    },
    production: () => env.production,
    fetch: overrides.fetch,
    now: overrides.now ?? (() => T0 + 10_000),
    logger: overrides.logger ?? silent,
  });
}

// Stamps are signed with the same key, so any guard instance can issue them.
const issuer = guard();

function fields(extra = {}, form = 'signup') {
  return { [STAMP_FIELD]: issuer.issueFormStamp(form, T0), [TURNSTILE_FIELD]: 'token', ...extra };
}

function headers(ip = '203.0.113.7') {
  return new Headers({ [IP_HEADER]: ip });
}

const submit = (extra = {}) => ({ form: 'signup', fields: fields(extra), headers: headers(), email: 'a@b.co' });

describe('policy', () => {
  it('throws for a form with no policy, so a new form fails loudly', async () => {
    await assert.rejects(guard().guardPublicForm({ ...submit(), form: 'contact' }), /no policy for form "contact"/);
  });

  it('throws for a form id Turnstile would not accept as an action', async () => {
    await assert.rejects(
      guard({ policies: { 'sign up!': POLICY } }).guardPublicForm({ ...submit(), form: 'sign up!' }),
      /Turnstile action/,
    );
  });

  it('throws for a policy with an empty reason', async () => {
    await assert.rejects(guard({ policies: { signup: { ...POLICY, reason: ' ' } } }).guardPublicForm(submit()), /incomplete/);
  });

  it('validateFormPolicies rejects a policy without reason, decider or date', () => {
    validateFormPolicies(POLICIES);
    validateFormPolicies({});
    for (const field of ['reason', 'decider', 'date']) {
      const { [field]: _dropped, ...rest } = POLICY;
      assert.throws(() => validateFormPolicies({ signup: rest }), /incomplete/, `missing ${field}`);
      assert.throws(() => validateFormPolicies({ signup: { ...POLICY, [field]: '' } }), /incomplete/, `empty ${field}`);
    }
    assert.throws(() => validateFormPolicies({ signup: { ...POLICY, date: '18/11/2026' } }), /incomplete/);
    assert.throws(() => validateFormPolicies({ 'bad id': POLICY }), /Turnstile action/);
  });

  it('hasFormPolicy answers for own keys only', () => {
    const g = guard();
    assert.equal(g.hasFormPolicy('signup'), true);
    assert.equal(g.hasFormPolicy('contact'), false);
    assert.equal(g.hasFormPolicy('toString'), false);
  });
});

describe('honeypot and fill time', () => {
  it('fakes success when the honeypot is filled, and counts nothing', async () => {
    const store = memoryStore();
    const result = await guard({ store, fetch: okFetch(PASS) }).guardPublicForm(submit({ [HONEYPOT_FIELD]: 'http://spam.example' }));
    assert.deepEqual(result, { action: 'fake-success', reason: 'honeypot' });
    assert.deepEqual(store.keys, []);
  });

  it('fakes success when the form comes back faster than minFillSeconds', async () => {
    const result = await guard({ now: () => T0 + 1000 }).guardPublicForm(submit());
    assert.deepEqual(result, { action: 'fake-success', reason: 'too-fast' });
  });

  it('rejects a missing or forged stamp', async () => {
    for (const stamp of [undefined, `${T0}.not-the-signature`, issuer.issueFormStamp('other-form', T0)]) {
      const result = await guard().guardPublicForm(submit({ [STAMP_FIELD]: stamp }));
      assert.equal(result.action, 'reject');
      assert.equal(result.status, 400);
      assert.equal(result.reason, 'stamp');
      assert.equal(result.message, GUARD_MESSAGES.stamp);
    }
  });

  it('rejects a stamp older than a day', () => {
    assert.equal(issuer.checkFormStamp(issuer.issueFormStamp('signup', T0), 'signup', 3, T0 + 25 * 3600 * 1000), 'invalid');
  });

  it('signs `${form}.${ts}` with HMAC-SHA256 base64url (live tabs depend on it)', () => {
    const expected = createHmac('sha256', STAMP_KEY).update(`signup.${T0}`).digest('base64url');
    assert.equal(issuer.issueFormStamp('signup', T0), `${T0}.${expected}`);
  });

  it('reads fields from FormData too', async () => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields())) fd.set(k, v);
    const result = await guard({ fetch: okFetch(PASS) }).guardPublicForm({ ...submit(), fields: fd });
    assert.deepEqual(result, { action: 'proceed', degraded: false });
  });

  it('throws when stampSecret returns an empty value', () => {
    for (const value of ['', '   ', undefined]) {
      const g = guard({ stampSecret: () => value });
      assert.throws(() => g.issueFormStamp('signup', T0), /stampSecret/);
    }
  });
});

describe('Turnstile', () => {
  it('proceeds when siteverify confirms the token for this form', async () => {
    const fetchImpl = okFetch(PASS);
    const result = await guard({ fetch: fetchImpl }).guardPublicForm(submit());
    assert.deepEqual(result, { action: 'proceed', degraded: false });
    const [, init] = fetchImpl.calls[0];
    const sent = new URLSearchParams(String(init.body));
    assert.equal(sent.get('secret'), 'real-looking-secret');
    assert.equal(sent.get('response'), 'token');
    assert.equal(sent.get('remoteip'), '203.0.113.7');
  });

  it('rejects a failed token, a token for another action, and a missing token', async () => {
    const cases = [
      [{}, { success: false, 'error-codes': ['invalid-input-response'] }],
      [{}, { ...PASS, action: 'newsletter' }],
      [{ [TURNSTILE_FIELD]: '' }, PASS],
    ];
    for (const [extra, answer] of cases) {
      const result = await guard({ fetch: okFetch(answer) }).guardPublicForm(submit(extra));
      assert.equal(result.action, 'reject');
      assert.equal(result.status, 400);
      assert.equal(result.reason, 'captcha');
    }
  });

  it('owner exception: no token while Cloudflare is unreachable proceeds degraded; no token otherwise is refused', async () => {
    const up = mockFn(async () => new Response(null, { status: 200 }));
    assert.deepEqual(await guard({ fetch: downFetch() }).guardPublicForm(submit({ [TURNSTILE_FIELD]: '' })), {
      action: 'proceed',
      degraded: true,
    });
    const refused = await guard({ fetch: up }).guardPublicForm(submit({ [TURNSTILE_FIELD]: '' }));
    assert.equal(refused.action, 'reject');
    assert.equal(refused.reason, 'captcha');
  });

  it('treats a siteverify 4xx as our error, not an outage', async () => {
    const bad = mockFn(async () => new Response('bad', { status: 400 }));
    const result = await guard({ fetch: bad }).guardPublicForm(submit());
    assert.equal(result.status, 503);
    assert.equal(result.reason, 'misconfigured');
  });

  it('refuses in production when the keys are missing, instead of turning the check off', async () => {
    const result = await guard({ env: { secretKey: '' } }).guardPublicForm(submit());
    assert.equal(result.status, 503);
    assert.equal(result.reason, 'misconfigured');
    assert.equal(result.message, GUARD_MESSAGES.misconfigured);
  });

  it("refuses Cloudflare's always-pass test secret in production", async () => {
    const result = await guard({ env: { secretKey: '1x0000000000000000000000000000000AA' }, fetch: okFetch(PASS) }).guardPublicForm(submit());
    assert.equal(result.status, 503);
    assert.equal(result.reason, 'misconfigured');
  });

  it("accepts Cloudflare's test-key answer (no action) only outside production", async () => {
    const answer = { success: true, 'error-codes': [], hostname: 'example.com', metadata: { result_with_testing_key: true } };
    const dev = await guard({
      env: { production: false, secretKey: '1x0000000000000000000000000000000AA' },
      fetch: okFetch(answer),
    }).guardPublicForm(submit());
    assert.deepEqual(dev, { action: 'proceed', degraded: false });
    const prod = await guard({ fetch: okFetch(answer) }).guardPublicForm(submit());
    assert.equal(prod.action, 'reject');
    assert.equal(prod.reason, 'captcha');
  });

  it('in production, rejects a token solved on another hostname or with none', async () => {
    for (const answer of [{ ...PASS, hostname: 'copy-of-the-form.example' }, { success: true, action: 'signup' }]) {
      const result = await guard({ fetch: okFetch(answer) }).guardPublicForm(submit());
      assert.equal(result.status, 400);
      assert.equal(result.reason, 'captcha');
    }
  });

  it("accepts the host's www twin, the same site", async () => {
    const result = await guard({ fetch: okFetch({ ...PASS, hostname: 'www.app.example.org' }) }).guardPublicForm(submit());
    assert.deepEqual(result, { action: 'proceed', degraded: false });
  });

  it('in production, rejects a token solved on localhost', async () => {
    const result = await guard({ fetch: okFetch({ ...PASS, hostname: 'localhost' }) }).guardPublicForm(submit());
    assert.equal(result.status, 400);
    assert.equal(result.reason, 'captcha');
  });

  it('compares the hostname without case, port or path', async () => {
    const result = await guard({
      env: { appUrl: 'https://App.Example.org:8443/en/' },
      fetch: okFetch({ ...PASS, hostname: 'APP.example.org' }),
    }).guardPublicForm(submit());
    assert.deepEqual(result, { action: 'proceed', degraded: false });
  });

  it('refuses in production when the app URL is unset or not a URL', async () => {
    for (const value of ['', 'app.example.org', undefined]) {
      const fetchImpl = okFetch(PASS);
      const result = await guard({ env: { appUrl: value }, fetch: fetchImpl }).guardPublicForm(submit());
      assert.equal(result.status, 503);
      assert.equal(result.reason, 'misconfigured');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  it('refuses an unset app URL in production even while Cloudflare is unreachable', async () => {
    const down = downFetch();
    const result = await guard({ env: { appUrl: '' }, fetch: down }).guardPublicForm(submit({ [TURNSTILE_FIELD]: '' }));
    assert.equal(result.status, 503);
    assert.equal(result.reason, 'misconfigured');
    assert.equal(down.calls.length, 0);
  });

  it('outside production accepts localhost and the app host, and still rejects another site', async () => {
    const env = { production: false, appUrl: '' };
    const local = await guard({ env, fetch: okFetch({ ...PASS, hostname: 'localhost' }) }).guardPublicForm(submit());
    assert.deepEqual(local, { action: 'proceed', degraded: false });
    const elsewhere = await guard({ env, fetch: okFetch({ ...PASS, hostname: 'copy-of-the-form.example' }) }).guardPublicForm(submit());
    assert.equal(elsewhere.status, 400);
    assert.equal(elsewhere.reason, 'captcha');
  });

  it('owner exception: siteverify internal-error proceeds degraded, the hostname check does not apply', async () => {
    const result = await guard({
      fetch: okFetch({ success: false, 'error-codes': ['internal-error'], hostname: 'elsewhere.example' }),
    }).guardPublicForm(submit());
    assert.deepEqual(result, { action: 'proceed', degraded: true });
  });

  it('a rejected secret is misconfigured, not an outage', async () => {
    const result = await guard({ fetch: okFetch({ success: false, 'error-codes': ['invalid-input-secret'] }) }).guardPublicForm(submit());
    assert.equal(result.status, 503);
    assert.equal(result.reason, 'misconfigured');
  });

  it('lets local development run without keys', async () => {
    const result = await guard({ env: { production: false, secretKey: '' } }).guardPublicForm(submit());
    assert.deepEqual(result, { action: 'proceed', degraded: true });
  });

  it('owner exception: a Cloudflare outage proceeds degraded, the other layers still apply', async () => {
    const store = memoryStore();
    const down = guard({ store, fetch: downFetch() });
    assert.deepEqual(await down.guardPublicForm(submit()), { action: 'proceed', degraded: true });

    const trap = await down.guardPublicForm(submit({ [HONEYPOT_FIELD]: 'x' }));
    assert.equal(trap.action, 'fake-success');

    await down.guardPublicForm({ ...submit(), headers: headers('198.51.100.1') });
    const third = await down.guardPublicForm({ ...submit(), headers: headers('198.51.100.2') });
    assert.equal(third.status, 429);
    assert.equal(third.reason, 'rate-email');

    const http503 = mockFn(async () => new Response('busy', { status: 503 }));
    const fourth = await guard({ store, fetch: http503 }).guardPublicForm({
      ...submit(),
      headers: headers('198.51.100.3'),
      email: 'other@b.co',
    });
    assert.deepEqual(fourth, { action: 'proceed', degraded: true });
  });

  it('logs through the injected logger', async () => {
    const lines = [];
    const logger = { warn: (m) => lines.push(['warn', m]), error: (m) => lines.push(['error', m]) };
    await guard({ env: { secretKey: '' }, logger }).guardPublicForm(submit());
    assert.equal(lines.length, 1);
    assert.equal(lines[0][0], 'error');
    assert.match(lines[0][1], /Turnstile keys missing in production/);
  });

  it('defaults the Turnstile getters to the scaffold env names', async () => {
    const names = ['TURNSTILE_SECRET_KEY', 'NEXT_PUBLIC_TURNSTILE_SITE_KEY', 'NEXT_PUBLIC_APP_URL'];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    process.env.TURNSTILE_SECRET_KEY = 'env-secret';
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = 'env-site';
    process.env.NEXT_PUBLIC_APP_URL = APP_URL;
    try {
      const fetchImpl = okFetch(PASS);
      const g = createFormGuard({
        policies: POLICIES,
        store: memoryStore(),
        stampSecret: () => STAMP_KEY,
        clientIp: (h) => clientIp(h, IP_HEADER),
        production: () => true,
        fetch: fetchImpl,
        now: () => T0 + 10_000,
        logger: silent,
      });
      assert.deepEqual(await g.guardPublicForm(submit()), { action: 'proceed', degraded: false });
      assert.equal(new URLSearchParams(String(fetchImpl.calls[0][1].body)).get('secret'), 'env-secret');
    } finally {
      for (const n of names) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
    }
  });
});

describe('widgetForm', () => {
  const policies = { quote: POLICY, 'quote-draft': { ...POLICY, perIp: { limit: 1, windowSeconds: 60 }, minFillSeconds: 20 } };
  const quoteFields = (extra = {}) => fields(extra, 'quote');
  const draftSubmit = (extra = {}) => ({
    form: 'quote-draft',
    widgetForm: 'quote',
    fields: quoteFields(extra),
    headers: headers(),
    email: 'a@b.co',
  });

  it("checks the stamp and the token against the widget's form", async () => {
    const fetchImpl = okFetch({ ...PASS, action: 'quote' });
    const result = await guard({ policies, fetch: fetchImpl, now: () => T0 + 30_000 }).guardPublicForm(draftSubmit());
    assert.deepEqual(result, { action: 'proceed', degraded: false });

    // A stamp signed for the submitting form is refused: it must be the widget's.
    const own = await guard({ policies, fetch: okFetch({ ...PASS, action: 'quote' }), now: () => T0 + 30_000 }).guardPublicForm({
      ...draftSubmit(),
      fields: fields({}, 'quote-draft'),
    });
    assert.equal(own.reason, 'stamp');

    // A token minted for the submitting form's action is refused.
    const wrongAction = await guard({ policies, fetch: okFetch({ ...PASS, action: 'quote-draft' }), now: () => T0 + 30_000 }).guardPublicForm(
      draftSubmit(),
    );
    assert.equal(wrongAction.reason, 'captcha');
  });

  it("keeps the submitting form's policy and counters", async () => {
    const store = memoryStore();
    // 10 s after render: past quote's 3 s, under quote-draft's 20 s -> too fast by the submitting form's policy.
    const early = await guard({ policies, store, fetch: okFetch({ ...PASS, action: 'quote' }) }).guardPublicForm(draftSubmit());
    assert.deepEqual(early, { action: 'fake-success', reason: 'too-fast' });

    const g = guard({ policies, store, fetch: okFetch({ ...PASS, action: 'quote' }), now: () => T0 + 30_000 });
    await g.guardPublicForm(draftSubmit());
    const second = await g.guardPublicForm(draftSubmit());
    assert.equal(second.reason, 'rate-ip');
    assert.ok(store.keys.every((k) => k.startsWith('form:quote-draft:')), store.keys.join(' '));
  });

  it('throws for an unknown widgetForm', async () => {
    await assert.rejects(guard({ policies }).guardPublicForm({ ...draftSubmit(), widgetForm: 'nope' }), /no policy for form "nope"/);
    await assert.rejects(guard({ policies }).guardPublicForm({ ...draftSubmit(), widgetForm: 'bad id!' }), /Turnstile action/);
  });
});

describe('limits', () => {
  it('limits per IP before calling Cloudflare', async () => {
    const store = memoryStore();
    const fetchImpl = okFetch(PASS);
    const g = guard({ store, fetch: fetchImpl });
    let last;
    for (let i = 0; i < 6; i++) {
      last = await g.guardPublicForm({ ...submit(), email: `user${i}@b.co` });
    }
    assert.equal(last.status, 429);
    assert.equal(last.reason, 'rate-ip');
    assert.equal(fetchImpl.calls.length, 5);
  });

  it('counts gmail dot and +tag variants as one inbox, whatever IP they come from', async () => {
    const g = guard({ fetch: okFetch(PASS) });
    const addresses = ['john.smith@gmail.com', 'johnsmith+promo@googlemail.com', 'J.O.H.N.Smith@Gmail.com'];
    const results = [];
    for (const [i, email] of addresses.entries()) {
      results.push(await g.guardPublicForm({ ...submit(), headers: headers(`192.0.2.${i + 1}`), email }));
    }
    assert.deepEqual(results.map((r) => r.action), ['proceed', 'proceed', 'reject']);
  });

  it('does not charge an email quota for a submit that failed the captcha', async () => {
    const store = memoryStore();
    await guard({ store, fetch: okFetch({ success: false }) }).guardPublicForm({ ...submit(), email: 'victim@b.co' });
    assert.equal(store.keys.some((k) => k.includes(':email:')), false);
  });

  it('stores hashed keys in the live format, never the raw IP or address', async () => {
    const store = memoryStore();
    await guard({ store, fetch: okFetch(PASS) }).guardPublicForm({ ...submit(), email: 'victim@b.co' });
    assert.doesNotMatch(store.keys.join(' '), /203\.0\.113\.7|victim/);
    const h = (v) => createHash('sha256').update(v).digest('base64url').slice(0, 32);
    assert.deepEqual(store.keys, [`form:signup:ip:${h('203.0.113.7')}`, `form:signup:email:${h('victim@b.co')}`]);
    assert.equal(hashLimitKey('203.0.113.7'), h('203.0.113.7'));
  });

  it('throws when a perEmail form gets no email', async () => {
    await assert.rejects(guard({ fetch: okFetch(PASS) }).guardPublicForm({ ...submit(), email: undefined }), /no email was passed/);
  });
});

describe('hardening found in review', () => {
  it('a store that answers with no number stops the form instead of skipping the limit', async () => {
    for (const answer of [undefined, null, NaN, '3']) {
      const g = guard({ store: { hit: async () => answer }, fetch: okFetch(PASS) });
      await assert.rejects(g.guardPublicForm(submit()), /returned no number/, String(answer));
    }
  });

  it('a stamp from the future and a stamp with a third segment are invalid', () => {
    const g = guard();
    const future = g.issueFormStamp('signup', T0 + 3_600_000);
    assert.equal(g.checkFormStamp(future, 'signup', 3, T0), 'invalid');
    const good = g.issueFormStamp('signup', T0);
    assert.equal(g.checkFormStamp(good, 'signup', 3, T0 + 10_000), 'ok');
    assert.equal(g.checkFormStamp(`${good}.extra`, 'signup', 3, T0 + 10_000), 'invalid');
  });

  it('NODE_ENV=production counts even when the app says it is not production', async () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const g = guard({ env: { production: false, secretKey: undefined, siteKey: undefined } });
      const result = await g.guardPublicForm(submit());
      assert.equal(result.action, 'reject');
      assert.equal(result.reason, 'misconfigured');
      assert.equal(result.status, 503);
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  });
});

describe('expectedTurnstileHostnames', () => {
  it('derives the site host and its www twin, plus localhost outside production', () => {
    assert.deepEqual([...expectedTurnstileHostnames('https://app.example.org', true)].sort(), ['app.example.org', 'www.app.example.org']);
    assert.deepEqual([...expectedTurnstileHostnames('https://www.app.example.org/', true)].sort(), ['app.example.org', 'www.app.example.org']);
    assert.deepEqual([...expectedTurnstileHostnames('http://localhost:3000', false)].sort(), ['127.0.0.1', 'localhost']);
    assert.equal(expectedTurnstileHostnames('', true).size, 0);
    assert.equal(expectedTurnstileHostnames('not a url', true).size, 0);
  });
});

describe('emailLimitKey', () => {
  it('normalizes only what reaches the same inbox', () => {
    assert.equal(emailLimitKey(' A.B+x@GMAIL.com '), 'ab@gmail.com');
    assert.equal(emailLimitKey('a.b+x@example.com'), 'a.b@example.com');
  });
});

describe('stampResponse', () => {
  it('answers 404 for a form with no policy', async () => {
    const res = guard().stampResponse(new Request(`https://app.example.org${STAMP_ENDPOINT}?form=contact`));
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'Unknown form' });
    const none = guard().stampResponse(new Request(`https://app.example.org${STAMP_ENDPOINT}`));
    assert.equal(none.status, 404);
  });

  it('answers a fresh stamp with Cache-Control no-store', async () => {
    const g = guard({ now: () => T0 });
    const res = g.stampResponse(new Request(`https://app.example.org${STAMP_ENDPOINT}?form=signup`));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { stamp } = await res.json();
    assert.equal(stamp, g.issueFormStamp('signup', T0));
    assert.equal(g.checkFormStamp(stamp, 'signup', 3, T0 + 5000), 'ok');
  });
});

describe('createSqlCounterStore', () => {
  it('passes [key, seconds] and converts string and bigint counts', async () => {
    const answers = [[{ count: '3' }], [{ count: 7n }], [{ count: 2 }], []];
    const run = mockFn(async () => answers.shift());
    const store = createSqlCounterStore(run);
    assert.equal(await store.hit('form:signup:ip:abc', 3600), 3);
    assert.equal(await store.peek('form:signup:ip:abc', 60), 7);
    assert.equal(await store.hit('k', 1), 2);
    assert.equal(await store.peek('k', 1), 0);
    assert.deepEqual(run.calls[0][1], ['form:signup:ip:abc', 3600]);
    assert.deepEqual(run.calls[1][1], ['form:signup:ip:abc', 60]);
    assert.match(run.calls[0][0], /^INSERT INTO form_rate_limit \(key, count, window_start\)/);
    assert.match(run.calls[0][0], /ON CONFLICT \(key\) DO UPDATE/);
    assert.match(run.calls[0][0], /make_interval\(secs => \$2::int\)/);
    assert.match(run.calls[0][0], /RETURNING count/);
    assert.match(run.calls[1][0], /^SELECT count FROM form_rate_limit/);
    assert.match(run.calls[1][0], /window_start >= now\(\) - make_interval\(secs => \$2::int\)/);
  });

  it('refuses a runner that returns no rows or no count, so a wrong wiring cannot leave the limits open', async () => {
    for (const answer of [1, [], undefined, [{}], [{ count: 'x' }]]) {
      const store = createSqlCounterStore(async () => answer);
      await assert.rejects(store.hit('k', 1), /returned no count/, JSON.stringify(answer ?? null));
    }
  });

  it('lets a database error reject, so the form fails instead of skipping its limits', async () => {
    const store = createSqlCounterStore(async () => {
      throw new Error('db down');
    });
    await assert.rejects(store.hit('k', 1), /db down/);
  });
});

describe('fields entry', () => {
  it('the built fields files import nothing server-only', () => {
    for (const rel of ['../dist/form-guard/fields.js', '../dist/cjs/form-guard/fields.js']) {
      const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
      assert.equal(src.includes('node:crypto'), false, rel);
      assert.doesNotMatch(src, /\bfrom\s*['"]|\brequire\(|\bimport\(/, rel);
    }
  });

  it('keeps the live field names', () => {
    assert.equal(HONEYPOT_FIELD, 'fg_homepage');
    assert.equal(STAMP_FIELD, 'fg_stamp');
    assert.equal(TURNSTILE_FIELD, 'cf-turnstile-response');
    assert.equal(STAMP_ENDPOINT, '/api/form-stamp');
  });

  it('readGuardFields copies the three guard fields, strings only', () => {
    const original = globalThis.FormData;
    const values = { [HONEYPOT_FIELD]: '', [STAMP_FIELD]: 'stamp', [TURNSTILE_FIELD]: { file: true }, other: 'x' };
    globalThis.FormData = class {
      constructor(form) {
        this.form = form;
      }
      get(name) {
        return this.form.values[name] ?? null;
      }
    };
    try {
      assert.deepEqual(readGuardFields({ values }), { [HONEYPOT_FIELD]: '', [STAMP_FIELD]: 'stamp' });
    } finally {
      globalThis.FormData = original;
    }
  });

  it('the CJS build loads and agrees with the ESM build', () => {
    const require = createRequire(import.meta.url);
    const cjs = require('../dist/cjs/form-guard/index.js');
    assert.equal(typeof cjs.createFormGuard, 'function');
    assert.equal(cjs.STAMP_FIELD, STAMP_FIELD);
    assert.equal(require('../dist/cjs/client-ip/index.js').clientIpHeaderFor('do'), 'do-connecting-ip');
  });
});

describe('clientIp', () => {
  it('maps deploy targets to headers', () => {
    assert.equal(clientIpHeaderFor('do'), 'do-connecting-ip');
    assert.equal(clientIpHeaderFor('vercel'), 'x-vercel-forwarded-for');
    assert.equal(clientIpHeaderFor('other'), 'x-forwarded-for');
  });

  it('reads each header, and Request, Headers and a headers-like object agree', () => {
    for (const header of ['do-connecting-ip', 'x-vercel-forwarded-for', 'x-forwarded-for']) {
      const h = new Headers({ [header]: '198.51.100.9' });
      const req = new Request('https://app.example.org/', { headers: h });
      assert.equal(clientIp(h, header), '198.51.100.9');
      assert.equal(clientIp(req, header), '198.51.100.9');
      assert.equal(clientIp({ headers: { get: (n) => h.get(n) } }, header), '198.51.100.9');
    }
  });

  it('reads only the named header', () => {
    const h = new Headers({ 'x-forwarded-for': '198.51.100.9' });
    assert.equal(clientIp(h, 'do-connecting-ip'), 'unknown');
  });

  it('takes the first entry of a comma list, trimmed', () => {
    const h = new Headers({ 'x-forwarded-for': ' 203.0.113.1 , 10.0.0.1' });
    assert.equal(clientIp(h, 'x-forwarded-for'), '203.0.113.1');
  });

  it('ignores a value over 64 characters', () => {
    const long = 'a'.repeat(65);
    assert.equal(clientIp(new Headers({ 'do-connecting-ip': long }), 'do-connecting-ip'), 'unknown');
    assert.equal(clientIp(new Headers({ 'do-connecting-ip': 'a'.repeat(64) }), 'do-connecting-ip'), 'a'.repeat(64));
    assert.equal(clientIp(new Headers({ 'x-forwarded-for': long, 'x-real-ip': '192.0.2.5' }), 'x-forwarded-for'), '192.0.2.5');
  });

  it('falls back to x-real-ip only for the generic header', () => {
    const h = new Headers({ 'x-real-ip': '192.0.2.5' });
    assert.equal(clientIp(h, 'x-forwarded-for'), '192.0.2.5');
    assert.equal(clientIp(h, 'do-connecting-ip'), 'unknown');
    assert.equal(clientIp(h, 'x-vercel-forwarded-for'), 'unknown');
  });

  it("answers 'unknown' when nothing is found", () => {
    assert.equal(clientIp(new Headers(), 'x-forwarded-for'), 'unknown');
  });
});

describe('exports map', () => {
  it('the three new entries resolve for import and require with the same API, and the root re-exports them', async () => {
    const require = createRequire(import.meta.url);
    const entries = {
      '@aquaminh/app-core/form-guard': [
        'GUARD_MESSAGES',
        'HONEYPOT_FIELD',
        'STAMP_ENDPOINT',
        'STAMP_FIELD',
        'TURNSTILE_FIELD',
        'createFormGuard',
        'createSqlCounterStore',
        'emailLimitKey',
        'expectedTurnstileHostnames',
        'hashLimitKey',
        'validateFormPolicies',
      ],
      '@aquaminh/app-core/form-guard/fields': ['HONEYPOT_FIELD', 'STAMP_ENDPOINT', 'STAMP_FIELD', 'TURNSTILE_FIELD', 'readGuardFields'],
      '@aquaminh/app-core/client-ip': ['clientIp', 'clientIpHeaderFor'],
    };
    const root = await import('@aquaminh/app-core');
    for (const [specifier, names] of Object.entries(entries)) {
      const esm = await import(specifier);
      const cjs = require(specifier);
      assert.deepEqual(Object.keys(esm).sort(), names, specifier);
      assert.deepEqual(Object.keys(cjs).filter((k) => k !== '__esModule').sort(), names, `${specifier} (require)`);
      for (const name of names) assert.ok(name in root, `root barrel re-exports ${name}`);
    }
  });
});
