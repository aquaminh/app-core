import { test } from 'node:test';
import assert from 'node:assert/strict';

const { createCacheClient } = await import('../dist/cache/index.js');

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

function captureWarns(fn) {
  const warns = [];
  const original = console.warn;
  console.warn = (...args) => warns.push(args.map(String).join(' '));
  return Promise.resolve()
    .then(fn)
    .then((value) => ({ value, warns }))
    .finally(() => {
      console.warn = original;
    });
}

const globToRegExp = (glob) =>
  new RegExp('^' + glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');

/**
 * One shared key store with a client per fetch-cache mode, each recording the
 * commands it received. SCAN pages over the key list `pageSize` keys at a
 * time, like a server that examines COUNT keys per call.
 */
function fakeRedis({ pageSize = 2, scan } = {}) {
  const store = new Map();
  const calls = { 'force-cache': [], 'no-store': [] };
  const modes = [];
  let snapshot = [];
  const createRedis = (mode) => {
    modes.push(mode);
    const log = calls[mode];
    return {
      get: async (key) => (log.push(['get', key]), store.get(key) ?? null),
      setex: async (key, ttl, value) => (log.push(['setex', key, ttl]), store.set(key, value), 'OK'),
      del: async (...keys) => (log.push(['del', ...keys]), keys.filter((k) => store.delete(k)).length),
      scan:
        scan ??
        (async (cursor, { match }) => {
          log.push(['scan', String(cursor), match]);
          // Redis returns every key that exists for the whole iteration even
          // when others are deleted meanwhile, so the cursor walks a snapshot
          // taken at cursor 0, not the shrinking live list.
          if (String(cursor) === '0') snapshot = [...store.keys()];
          const all = snapshot;
          const start = Number(cursor);
          const page = all.slice(start, start + pageSize).filter((k) => globToRegExp(match).test(k));
          const next = start + pageSize >= all.length ? '0' : String(start + pageSize);
          return [next, page];
        }),
    };
  };
  return { store, calls, modes, createRedis };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test('without Redis: the fetcher runs every time and invalidation is a no-op', () =>
  withEnv({ UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined }, async () => {
    const cache = createCacheClient();
    let runs = 0;
    assert.equal(await cache.getCached('a', async () => ++runs), 1);
    assert.equal(await cache.getCached('a', async () => ++runs), 2);
    await cache.invalidateCache('a');
    await cache.invalidateCachePattern('*');
  }));

test('reads go through the force-cache client; a hit skips the fetcher', async () => {
  const redis = fakeRedis();
  const cache = createCacheClient({ createRedis: redis.createRedis, keyPrefix: 'app:' });
  let runs = 0;
  assert.equal(await cache.getCached('k', async () => ++runs, 60), 1);
  await settle();
  assert.equal(await cache.getCached('k', async () => ++runs, 60), 1);
  assert.deepEqual(redis.modes.sort(), ['force-cache', 'no-store']);
  assert.deepEqual(redis.calls['force-cache'].map((c) => c[0]), ['get', 'setex', 'get']);
  assert.equal(redis.calls['no-store'].length, 0);
  assert.equal(redis.store.get('app:k').__sc, 1);
});

test('invalidateCache deletes through the no-store client, never the force-cache one', async () => {
  const redis = fakeRedis();
  const cache = createCacheClient({ createRedis: redis.createRedis, keyPrefix: 'app:' });
  let runs = 0;
  await cache.getCached('k', async () => ++runs);
  await settle();
  await cache.invalidateCache('k');
  await cache.invalidateCache('k');
  assert.deepEqual(redis.calls['no-store'], [['del', 'app:k'], ['del', 'app:k']]);
  assert.ok(!redis.calls['force-cache'].some((c) => c[0] === 'del'));
  assert.equal(await cache.getCached('k', async () => ++runs), 2);
});

test('invalidateCachePattern scans in pages with the prefix and deletes only matches', async () => {
  const redis = fakeRedis({ pageSize: 2 });
  for (const key of ['app:home:1', 'other:home:1', 'app:home:2', 'app:user:1', 'app:home:3']) {
    redis.store.set(key, 1);
  }
  const cache = createCacheClient({ createRedis: redis.createRedis, keyPrefix: 'app:' });
  await cache.invalidateCachePattern('home:*');
  assert.deepEqual([...redis.store.keys()].sort(), ['app:user:1', 'other:home:1']);
  const scans = redis.calls['no-store'].filter((c) => c[0] === 'scan');
  assert.deepEqual(scans.map((c) => c[1]), ['0', '2', '4']);
  assert.ok(scans.every((c) => c[2] === 'app:home:*'));
  assert.equal(redis.calls['force-cache'].length, 0);
});

test('a page with no match does not end the scan before the cursor returns to 0', async () => {
  const redis = fakeRedis({ pageSize: 1 });
  for (const key of ['x:1', 'x:2', 'home:1']) redis.store.set(key, 1);
  const cache = createCacheClient({ createRedis: redis.createRedis });
  await cache.invalidateCachePattern('home:*');
  assert.deepEqual([...redis.store.keys()], ['x:1', 'x:2']);
});

test('a numeric cursor 0 (as some clients return it) ends the scan', async () => {
  let scans = 0;
  const redis = fakeRedis({ scan: async () => (scans++, [0, []]) });
  await createCacheClient({ createRedis: redis.createRedis }).invalidateCachePattern('*');
  assert.equal(scans, 1);
});

test('a server that never returns cursor 0: the scan stops at its page cap with a warning', async () => {
  let scans = 0;
  const redis = fakeRedis({ scan: async () => (scans++, ['7', []]) });
  const { warns } = await captureWarns(() =>
    createCacheClient({ createRedis: redis.createRedis }).invalidateCachePattern('home:*')
  );
  assert.equal(scans, 1000);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /stopped after 1000 pages/);
});

test('a failing scan is logged and does not throw', async () => {
  const redis = fakeRedis({ scan: async () => Promise.reject(new Error('down')) });
  const { warns } = await captureWarns(() =>
    createCacheClient({ createRedis: redis.createRedis }).invalidateCachePattern('home:*')
  );
  assert.equal(warns.length, 1);
});

test('enableDynamicClient: getCachedDynamic reads through the no-store client', async () => {
  const redis = fakeRedis();
  const cache = createCacheClient({ createRedis: redis.createRedis, enableDynamicClient: true });
  assert.equal(await cache.getCachedDynamic('k', async () => 'v'), 'v');
  assert.deepEqual(redis.calls['no-store'].map((c) => c[0]), ['get', 'setex']);
  assert.equal(createCacheClient({ createRedis: redis.createRedis }).getCachedDynamic, undefined);
});

test('an envelope older than the ttl is a miss (transport replay protection kept)', async () => {
  const redis = fakeRedis();
  redis.store.set('k', { __sc: 1, at: Date.now() - 120_000, data: 'old' });
  const cache = createCacheClient({ createRedis: redis.createRedis });
  assert.equal(await cache.getCached('k', async () => 'new', 60), 'new');
});

test('the read-your-writes token of the invalidating client is handed to the reading client', async () => {
  const clients = {};
  const createRedis = (mode) =>
    (clients[mode] = {
      get: async () => null,
      setex: async () => 'OK',
      del: async function () {
        this.readYourWritesSyncToken = 'token-after-del';
        return 1;
      },
      scan: async function () {
        this.readYourWritesSyncToken = 'token-after-scan';
        return ['0', []];
      },
    });
  const cache = createCacheClient({ createRedis });
  await cache.invalidateCache('k');
  assert.equal(clients['force-cache'].readYourWritesSyncToken, 'token-after-del');
  await cache.invalidateCachePattern('k:*');
  assert.equal(clients['force-cache'].readYourWritesSyncToken, 'token-after-scan');
});
