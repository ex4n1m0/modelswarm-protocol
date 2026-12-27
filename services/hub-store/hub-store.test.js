'use strict';

/*
 * Tests for hub-store: real TCP sockets on 127.0.0.1 with ephemeral ports.
 * `node --test` runs them against the fake Redis in testing/fake-redis.js.
 * Given HUB_STORE_TEST_REDIS_URL (a redis:// address of a database that may be
 * written to), the same protocol tests run once more against the real Redis —
 * that is the run that counts on the machine the service is deployed to.
 *
 * Nothing is printed on success beyond the test runner's own output.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { randomBytes } = require('node:crypto');

const { RedisClient, RespReader, StoreDown, createHubStoreServer, encodeCommand, parseRedisUrl } = require('./server.js');
const { createFakeRedis } = require('./testing/fake-redis.js');

const TOKEN = 't'.repeat(48);
const REAL_URL = process.env.HUB_STORE_TEST_REDIS_URL || null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The service over a Redis address, listening on an ephemeral port. */
async function startHub({ url, token = TOKEN, serverOptions = {}, clientOptions = {}, timeoutMs = 5000 }) {
  const logs = [];
  const log = (message) => logs.push(message);
  const address = parseRedisUrl(url);
  const redis = new RedisClient({ ...address, log, ...clientOptions });
  const { server, close } = createHubStoreServer({ redis, token, log, ...serverOptions });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const until = Date.now() + timeoutMs;
  while (!redis.ready) {
    if (Date.now() > until) throw new Error('the Redis client never became ready');
    await sleep(10);
  }
  return {
    port: server.address().port,
    redis,
    logs,
    async stop() {
      await close();
      redis.close();
    },
  };
}

function request(port, method, path, { token = TOKEN, body, headers = {}, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const sent = {
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
        ...headers,
      },
    };
    const req = http.request(sent, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve(raw ? { status: res.statusCode, text } : { status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const enc = encodeURIComponent;
const pipe = (port, commands, options) => request(port, 'POST', '/pipeline', { body: JSON.stringify(commands), ...options });

// Keys carry a tag of this run: against a real Redis, a run that was stopped
// before its clean-up must not leave a key that the next run's NX or counts
// would trip over (it did, once, on the VM).
const RUN = randomBytes(4).toString('hex');
let n = 0;
const key = (name) => `dm1:t:${RUN}:${(n += 1)}:${name}`;

// A value with everything the path form has to carry intact: quotes,
// backslashes, slashes, non-ASCII.
const VALUE = JSON.stringify({
  addrs: ['/dns/relay.deepflux.space/tcp/443/x-parity-ws/%2F/p2p/12D3KooWABC', '/ip4/127.0.0.1/tcp/1'],
  note: 'é — ✓ "quoted" back\\slash',
  n: 1,
  nil: null,
});

// ---------------------------------------------------------------------------

const backends = [
  {
    label: 'over the fake Redis',
    async start() {
      const fake = createFakeRedis({});
      await fake.listen();
      return { url: fake.url(), pass: (ms) => fake.advance(ms), stop: () => fake.close(), fake };
    },
  },
];
if (REAL_URL) {
  backends.push({
    label: 'over the real Redis',
    async start() {
      return { url: REAL_URL, pass: (ms) => sleep(ms), stop: () => {} };
    },
  });
}

for (const backend of backends) {
  describe(`${backend.label}: the protocol the account server uses`, () => {
    test("GET /healthz answers without a token", async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const r = await request(hub.port, 'GET', '/healthz', { token: null });
        assert.equal(r.status, 200);
        assert.deepEqual(r.json, { ok: true });
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('a request without the token, or with a wrong one, is refused and reaches nothing', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        for (const token of [null, 'short', `${TOKEN}x`, TOKEN.slice(0, 47)]) {
          const r = await request(hub.port, 'GET', `/set/${enc(key('k'))}/v?EX=5`, { token });
          assert.equal(r.status, 401, `token ${String(token)}: ${r.text}`);
          assert.deepEqual(r.json, { error: 'Unauthorized' });
        }
        const other = await request(hub.port, 'GET', `/set/${enc(key('k'))}/v?EX=5`, {
          token: null,
          headers: { authorization: `Basic ${TOKEN}` },
        });
        assert.equal(other.status, 401);
        const stored = await request(hub.port, 'POST', '/pipeline', {
          body: JSON.stringify([['get', 'dm1:t:nope']]),
        });
        assert.deepEqual(stored.json, [{ result: null }]);
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('set and get over the path: the value comes back byte for byte, and expires', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('peer');
        const set = await request(hub.port, 'GET', `/set/${enc(k)}/${enc(VALUE)}?EX=300`);
        assert.deepEqual(set.json, { result: 'OK' }, set.text);
        const got = await request(hub.port, 'GET', `/get/${enc(k)}`);
        assert.deepEqual(got.json, { result: VALUE });
        const missing = await request(hub.port, 'GET', `/get/${enc(key('absent'))}`);
        assert.deepEqual(missing.json, { result: null });

        const brief = key('brief');
        await request(hub.port, 'GET', `/set/${enc(brief)}/x?EX=1`);
        assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(brief)}`)).json, { result: 'x' });
        await b.pass(1300);
        assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(brief)}`)).json, { result: null });
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('SET NX refuses while the key lives, and takes it once the key is gone', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('room');
        const first = await request(hub.port, 'GET', `/set/${enc(k)}/first?EX=1&NX`);
        assert.deepEqual(first.json, { result: 'OK' });
        const second = await request(hub.port, 'GET', `/set/${enc(k)}/second?EX=300&NX`);
        assert.deepEqual(second.json, { result: null });
        assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(k)}`)).json, { result: 'first' });
        await b.pass(1300);
        const third = await request(hub.port, 'GET', `/set/${enc(k)}/third?EX=300&NX`);
        assert.deepEqual(third.json, { result: 'OK' });
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('a pipeline runs its commands in order and answers in order', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('inbox');
        const r = await pipe(hub.port, [
          ['rpush', k, 'a'],
          ['rpush', k, 'b'],
          ['expire', k, '86400'],
          ['ltrim', k, '-32', '-1'],
        ]);
        assert.equal(r.status, 200, r.text);
        assert.deepEqual(r.json, [{ result: 1 }, { result: 2 }, { result: 1 }, { result: 'OK' }]);
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('the drain the account server uses today: LRANGE then DEL returns the box and clears it', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('inbox');
        await pipe(hub.port, [['rpush', k, '{"to":1}'], ['rpush', k, '{"to":2}']]);
        const drain = await pipe(hub.port, [
          ['lrange', k, '0', '-1'],
          ['del', k],
        ]);
        assert.deepEqual(drain.json, [{ result: ['{"to":1}', '{"to":2}'] }, { result: 1 }]);
        const again = await pipe(hub.port, [
          ['lrange', k, '0', '-1'],
          ['del', k],
        ]);
        assert.deepEqual(again.json, [{ result: [] }, { result: 0 }]);
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('the drain the account server moves to: LMPOP answers [key, items], or null on an empty box', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('inbox');
        await pipe(hub.port, [['rpush', k, 'a'], ['rpush', k, 'b'], ['rpush', k, 'c']]);
        const all = await pipe(hub.port, [['lmpop', '1', k, 'LEFT', 'COUNT', '32']]);
        assert.deepEqual(all.json, [{ result: [k, ['a', 'b', 'c']] }]);
        const empty = await pipe(hub.port, [['lmpop', '1', k, 'LEFT', 'COUNT', '32']]);
        assert.deepEqual(empty.json, [{ result: null }]);
        const absent = await pipe(hub.port, [['lmpop', '1', key('nobody'), 'LEFT', 'COUNT', '32']]);
        assert.deepEqual(absent.json, [{ result: null }]);
        const path = await request(hub.port, 'GET', `/lmpop/1/${enc(k)}`);
        assert.deepEqual(path.json, { result: null });
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('LMPOP takes COUNT items off the left and leaves the rest in order', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('inbox');
        await pipe(hub.port, [['rpush', k, 'a'], ['rpush', k, 'b'], ['rpush', k, 'c'], ['rpush', k, 'd']]);
        const two = await pipe(hub.port, [['lmpop', '1', k, 'COUNT', '2']]);
        assert.deepEqual(two.json, [{ result: [k, ['a', 'b']] }]);
        const one = await pipe(hub.port, [['lmpop', '1', k, 'LEFT']]);
        assert.deepEqual(one.json, [{ result: [k, ['c']] }]);
        const rest = await pipe(hub.port, [['lrange', k, '0', '-1']]);
        assert.deepEqual(rest.json, [{ result: ['d'] }]);
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('LMPOP with arguments this service does not serve is refused', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('inbox');
        const refused = [
          ['lmpop', '2', k, key('other'), 'LEFT'],
          ['lmpop', '1', k, 'RIGHT'],
          ['lmpop', '1', k, 'COUNT', '0'],
          ['lmpop', '1', k, 'COUNT', '65'],
          ['lmpop', '1', k, 'COUNT'],
          ['lmpop', '1', k, 'LEFT', 'LEFT'],
          ['lmpop', '1'],
          ['lmpop', '1', k, 'EXTRA'],
        ];
        for (const command of refused) {
          const r = await pipe(hub.port, [command]);
          assert.equal(r.status, 200);
          assert.match(r.json[0].error, /^lmpop:|wrong number of arguments/, JSON.stringify(command));
        }
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('a box keeps only its last 32 items', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('inbox');
        const commands = [];
        for (let i = 0; i < 33; i += 1) commands.push(['rpush', k, `item-${i}`]);
        commands.push(['expire', k, '86400'], ['ltrim', k, '-32', '-1']);
        const r = await pipe(hub.port, commands);
        assert.equal(r.status, 200, r.text);
        const kept = await pipe(hub.port, [['lrange', k, '0', '-1']]);
        const items = kept.json[0].result;
        assert.equal(items.length, 32);
        assert.equal(items[0], 'item-1');
        assert.equal(items[31], 'item-32');
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('presence: the beat prunes what expired and counts the rest', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('presence');
        const beat = async (token, expiresAt) =>
          pipe(hub.port, [
            ['zadd', k, String(expiresAt), token],
            ['expire', k, '900'],
            ['zremrangebyscore', k, '-inf', '1000'],
            ['zcard', k],
          ]);
        const a = await beat('aaaa', 1300);
        assert.deepEqual(a.json.slice(0, 3), [{ result: 1 }, { result: 1 }, { result: 0 }]);
        const b2 = await beat('bbbb', 1600);
        assert.deepEqual(b2.json.slice(0, 3), [{ result: 1 }, { result: 1 }, { result: 0 }]);
        assert.equal(b2.json[3].result, 2);
        const later = await pipe(hub.port, [
          ['zremrangebyscore', k, '-inf', '1500'],
          ['zcard', k],
        ]);
        assert.deepEqual(later.json, [{ result: 1 }, { result: 1 }]);
        const leave = await pipe(hub.port, [['zrem', k, 'bbbb']]);
        assert.deepEqual(leave.json, [{ result: 1 }]);
        assert.deepEqual((await pipe(hub.port, [['zcard', k]])).json, [{ result: 0 }]);
        const expiredSet = key('presence');
        await pipe(hub.port, [['zadd', expiredSet, '9', 'cccc'], ['expire', expiredSet, '1']]);
        await b.pass(1300);
        assert.deepEqual((await pipe(hub.port, [['zcard', expiredSet]])).json, [{ result: 0 }]);
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('one command of a pipeline that fails does not stop the others', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('string');
        await request(hub.port, 'GET', `/set/${enc(k)}/v?EX=300`);
        const r = await pipe(hub.port, [
          ['lrange', k, '0', '-1'],
          ['expire', k, 'not-a-number'],
          ['get', k],
          ['zcard', k],
        ]);
        assert.equal(r.status, 200);
        assert.match(r.json[0].error, /WRONGTYPE/);
        assert.match(r.json[1].error, /integer/);
        assert.deepEqual(r.json[2], { result: 'v' });
        assert.match(r.json[3].error, /WRONGTYPE/);
        const single = await request(hub.port, 'GET', `/lrange/${enc(k)}/0/-1`);
        assert.equal(single.status, 400);
        assert.match(single.json.error, /WRONGTYPE/);
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test("commands the hub routes do not use are refused, alone and inside a pipeline", async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('k');
        const others = ['flushall', 'flushdb', 'config', 'keys', 'eval', 'evalsha', 'script', 'shutdown', 'debug', 'select', 'auth', 'multi', 'exec', 'discard', 'rename', 'sadd', 'sinterstore', 'sort', 'getdel', 'setex', 'copy', 'move', 'lset', 'linsert', 'blpop', 'subscribe', 'client', 'slaveof', 'replicaof', 'restore', 'dump', 'migrate', 'bitop', 'setrange'];
        for (const command of others) {
          const alone = await request(hub.port, 'GET', `/${command}/${enc(k)}/x`);
          assert.equal(alone.status, 400, command);
          assert.match(alone.json.error, /unsupported command/, command);
          const inPipe = await pipe(hub.port, [['get', k], [command, k, 'x'], ['get', k]]);
          assert.equal(inPipe.status, 200, command);
          assert.match(inPipe.json[1].error, /unsupported command/, command);
          assert.deepEqual(inPipe.json[0], { result: null });
          assert.deepEqual(inPipe.json[2], { result: null });
        }
        const upper = await request(hub.port, 'GET', `/FLUSHALL/${enc(k)}`);
        assert.equal(upper.status, 400);
        // Names every object already has are not commands either.
        for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
          const r = await request(hub.port, 'GET', `/${name}/${enc(k)}/x`);
          assert.equal(r.status, 400, name);
          assert.match(r.json.error, /unsupported command/, name);
        }
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('keys outside dm1: are refused', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        for (const bad of ['peer:abc', 'dm1', 'dm1a:x', 'inbox:x', 'rl:x', 'DM1:x']) {
          const alone = await request(hub.port, 'GET', `/set/${enc(bad)}/v?EX=5`);
          assert.equal(alone.status, 400, bad);
          assert.match(alone.json.error, /keys start with "dm1:"/);
          const inPipe = await pipe(hub.port, [['zadd', bad, '1', 'm'], ['expire', bad, '1'], ['del', bad]]);
          for (const element of inPipe.json) assert.match(element.error, /keys start with/, bad);
        }
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('a malformed request is refused with 400', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('k');
        const cases = [
          ['GET', `/get/${enc(k)}/extra`],
          ['GET', '/get'],
          ['GET', `/set/${enc(k)}`],
          ['GET', `/set/${enc(k)}/v?EX=300&EX=5&EX=5&EX=5&EX=5&EX=5&EX=5`],
          ['GET', `/set/${enc(k)}/%E0%A4%A`],
          ['GET', `/get/${enc(k)}?%E0%A4%A`],
          ['POST', '/pipeline', JSON.stringify({ get: k })],
          ['POST', '/pipeline', JSON.stringify(['get', k, ['x']])],
          ['POST', '/pipeline', JSON.stringify([[k, 5]])],
          ['POST', '/pipeline', 'not json'],
          ['POST', '/pipeline', '"a string"'],
          ['POST', `/get`, JSON.stringify({ a: 1 })],
          ['POST', `/get`, JSON.stringify([k, 7])],
          ['POST', '/get', 'not json'],
          ['GET', `/${enc('get with space')}/${enc(k)}`],
        ];
        for (const [method, path, body] of cases) {
          const r = await request(hub.port, method, path, { body });
          assert.equal(r.status, 400, `${method} ${path}: ${r.text}`);
          assert.equal(typeof r.json.error, 'string');
        }
        assert.equal((await request(hub.port, 'GET', '/')).status, 404);
        assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(k)}`)).json, { result: null });
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('a body over the cap is refused with 413 and nothing is stored', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url, serverOptions: { maxBodyBytes: 64 } });
      try {
        const k = key('k');
        const big = await pipe(hub.port, [['set', k, 'x'.repeat(200)]]);
        assert.equal(big.status, 413, big.text);
        assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(k)}`)).json, { result: null });
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('a method other than GET or POST is refused with 405', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        for (const method of ['DELETE', 'PUT', 'PATCH', 'HEAD']) {
          const r = await request(hub.port, method, `/get/${enc(key('k'))}`);
          assert.equal(r.status, 405, method);
        }
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('POST /<command> takes its arguments from a JSON array in the body', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('k');
        const set = await request(hub.port, 'POST', '/set', { body: JSON.stringify([k, 'v', 'EX', '300', 'NX']) });
        assert.deepEqual(set.json, { result: 'OK' }, set.text);
        assert.deepEqual((await request(hub.port, 'POST', '/get', { body: JSON.stringify([k]) })).json, { result: 'v' });
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('a registration as long as the hub schemas allow passes whole — as a body, not a URL', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = key('peer');
        const record = JSON.stringify({
          addrs: Array.from({ length: 128 }, (_, i) => `/dns/relay${i}.example/tcp/443/x-parity-ws/${'x'.repeat(1024)}`.slice(0, 1024)),
        });
        assert.ok(Buffer.byteLength(record) > 128 * 1024);
        // The form the account server uses: `POST /set`, the arguments in the body.
        const set = await request(hub.port, 'POST', '/set', { body: JSON.stringify([k, record, 'EX', '300']) });
        assert.deepEqual(set.json, { result: 'OK' }, set.text.slice(0, 200));
        const got = await request(hub.port, 'POST', '/get', { body: JSON.stringify([k]) });
        assert.deepEqual(got.json, { result: record });
        // The same thing in a URL is not taken: Node stops so long a request
        // head itself — a 431, or the connection closed before an answer.
        let asUrl;
        try {
          asUrl = await request(hub.port, 'GET', `/set/${enc(key('peer2'))}/${enc(record)}?EX=300`);
        } catch (err) {
          asUrl = { status: err.code };
        }
        assert.ok(asUrl.status === 431 || asUrl.status === 'ECONNRESET', `a URL of this length: ${asUrl.status}`);
        assert.deepEqual((await request(hub.port, 'POST', '/get', { body: JSON.stringify([key('peer2')]) })).json, { result: null });
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('in the URL form, a key or a value with +, %, # or ? in it comes back the same', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const k = 'dm1:peer:a+b%23c?d%25e';
        const value = '{"note":"x+y%z#w?q","slash":"/a/b"}';
        const set = await request(hub.port, 'GET', `/set/${enc(k)}/${enc(value)}?EX=300`);
        assert.deepEqual(set.json, { result: 'OK' }, set.text.slice(0, 200));
        assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(k)}`)).json, { result: value });
        // A plus is a plus, not a space.
        assert.deepEqual((await request(hub.port, 'GET', `/get/${enc('dm1:peer:a b%23c?d%25e')}`)).json, { result: null });
      } finally {
        await hub.stop();
        await b.stop();
      }
    });

    test('concurrent requests: a transaction never swallows another request\'s command', async () => {
      const b = await backend.start();
      const hub = await startHub({ url: b.url });
      try {
        const list = key('list');
        const flat = key('flat');
        const fill = [['set', flat, VALUE, 'EX', '300']];
        for (let i = 0; i < 30; i += 1) fill.push(['rpush', list, `m${i}`]);
        assert.equal((await pipe(hub.port, fill)).status, 200);
        const asks = [];
        for (let i = 0; i < 30; i += 1) {
          asks.push(pipe(hub.port, [['lmpop', '1', list, 'LEFT', 'COUNT', '1']]));
          asks.push(pipe(hub.port, [['get', flat]]));
        }
        const answers = await Promise.all(asks);
        const popped = [];
        for (let i = 0; i < answers.length; i += 2) {
          assert.equal(answers[i].status, 200, answers[i].text);
          const result = answers[i].json[0].result;
          if (result !== null) {
            assert.equal(result[0], list);
            assert.equal(result[1].length, 1);
            popped.push(result[1][0]);
          }
          assert.deepEqual(answers[i + 1].json, [{ result: VALUE }]);
        }
        assert.equal(popped.length, 30);
        assert.equal(new Set(popped).size, 30);
      } finally {
        await hub.stop();
        await b.stop();
      }
    });
  });
}

// ---------------------------------------------------------------------------

describe('how it fails, over the fake Redis', () => {
  const start = async (clientOptions = {}) => {
    const fake = createFakeRedis({});
    await fake.listen();
    const hub = await startHub({ url: fake.url(), clientOptions: { commandTimeoutMs: 400, ...clientOptions } });
    return { fake, hub };
  };

  test('while its Redis is away every answer is a quick 503, and it recovers by itself', async () => {
    const { fake, hub } = await start();
    try {
      const k = key('k');
      await request(hub.port, 'GET', `/set/${enc(k)}/v?EX=300`);
      fake.dropConnections();
      const began = Date.now();
      const away = await request(hub.port, 'GET', `/get/${enc(k)}`);
      assert.equal(away.status, 503, away.text);
      assert.deepEqual(away.json, { error: 'the store is unavailable' });
      assert.ok(Date.now() - began < 300, 'it must not wait for a Redis that is away');
      const health = await request(hub.port, 'GET', '/healthz', { token: null });
      assert.deepEqual(health.json, { ok: false });
      await sleep(900);
      assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(k)}`)).json, { result: 'v' });
      assert.deepEqual((await request(hub.port, 'GET', '/healthz', { token: null })).json, { ok: true });
      assert.ok(hub.logs.includes('redis: connected'));
    } finally {
      await hub.stop();
      await fake.close();
    }
  });

  test('a command Redis never answers times out, drops that connection, and serves again after the reconnect', async () => {
    const { fake, hub } = await start();
    try {
      fake.setSilent(true);
      const began = Date.now();
      const stuck = await pipe(hub.port, [['get', key('k')]]);
      assert.equal(stuck.status, 503, stuck.text);
      const took = Date.now() - began;
      assert.ok(took >= 350 && took < 2000, `took ${took} ms`);
      assert.ok(hub.logs.includes('redis: connected'));
      fake.setSilent(false);
      await sleep(900);
      const k = key('k');
      assert.deepEqual((await request(hub.port, 'GET', `/set/${enc(k)}/v?EX=300`)).json, { result: 'OK' });
    } finally {
      await hub.stop();
      await fake.close();
    }
  });

  test("a reply that makes no sense drops the connection, and it serves again after the reconnect", async () => {
    const { fake, hub } = await start();
    try {
      const k = key('k');
      await request(hub.port, 'GET', `/set/${enc(k)}/v?EX=300`);
      fake.sendRaw('this is not a reply\r\n');
      await sleep(900);
      assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(k)}`)).json, { result: 'v' });
    } finally {
      await hub.stop();
      await fake.close();
    }
  });

  test('replies that arrive one byte at a time are read whole', async () => {
    const { fake, hub } = await start();
    try {
      fake.setByteByByte(true);
      const k = key('k');
      const list = key('list');
      const value = `first\r\nsecond\r\n${VALUE}\r\nü`;
      await request(hub.port, 'GET', `/set/${enc(k)}/${enc(value)}?EX=300`);
      assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(k)}`)).json, { result: value });
      const zset = key('zset');
      const r = await pipe(hub.port, [
        ['rpush', list, 'a\r\nb'],
        ['lrange', list, '0', '-1'],
        ['zadd', zset, '1.5', 'mémbér'],
        ['zcard', zset],
      ]);
      assert.deepEqual(r.json, [{ result: 1 }, { result: ['a\r\nb'] }, { result: 1 }, { result: 1 }]);
    } finally {
      await hub.stop();
      await fake.close();
    }
  });

  test('to a Redis nobody listens to, it fails fast and keeps trying', async () => {
    const fake = createFakeRedis({});
    await fake.listen();
    const deadPort = fake.url().replace(/.*:(\d+)$/, '$1');
    await fake.close();
    const logs = [];
    const client = new RedisClient({ host: '127.0.0.1', port: Number(deadPort), log: (m) => logs.push(m) });
    try {
      const began = Date.now();
      await assert.rejects(client.call(['ping', key('k')]), StoreDown);
      assert.ok(Date.now() - began < 300);
      assert.equal(client.ready, false);
    } finally {
      client.close();
    }
  });

  test('with a password set the client signs in; the wrong one is reported without being printed', async () => {
    const password = 'p@ss:word/ü';
    const fake = createFakeRedis({ password });
    const { port } = await fake.listen();
    const hub = await startHub({ url: fake.url() });
    try {
      const k = key('k');
      assert.deepEqual((await request(hub.port, 'GET', `/set/${enc(k)}/v?EX=300`)).json, { result: 'OK' });
      assert.deepEqual(fake.calls[0], ['auth', password]);
    } finally {
      await hub.stop();
    }
    const logs = [];
    const wrong = new RedisClient({ host: '127.0.0.1', port, password: 'nope', log: (m) => logs.push(m), connectTimeoutMs: 1000 });
    try {
      await sleep(400);
      assert.equal(wrong.ready, false);
      assert.ok(logs.some((m) => /refused the password/.test(m)));
      assert.ok(!logs.some((m) => m.includes('nope')));
    } finally {
      wrong.close();
      await fake.close();
    }
  });

  test('the token, the keys and the stored values never reach the log', async () => {
    const { fake, hub } = await start();
    try {
      const k = key('secret-marker-key-7Q');
      const value = 'secret-marker-value-7Q';
      await request(hub.port, 'GET', `/set/${enc(k)}/${enc(value)}?EX=300`, { token: null });
      await request(hub.port, 'GET', `/set/${enc('outside:marker')}/x?EX=5`);
      await pipe(hub.port, [['flushall'], ['lrange', k, '0', '-1']]);
      fake.dropConnections();
      await request(hub.port, 'GET', `/get/${enc(k)}`);
      await request(hub.port, 'GET', `/get/${enc(k)}`);
      const all = hub.logs.join('\n');
      assert.ok(hub.logs.length > 0);
      for (const secret of [TOKEN, 'secret-marker-key', 'secret-marker-value', 'outside:marker']) {
        assert.ok(!all.includes(secret), secret);
      }
    } finally {
      await hub.stop();
      await fake.close();
    }
  });

  test('refusals are logged at most once every ten seconds per kind', async () => {
    const { fake, hub } = await start();
    try {
      for (let i = 0; i < 25; i += 1) await request(hub.port, 'GET', `/get/${enc(key('k'))}`, { token: 'wrong' });
      assert.equal(hub.logs.filter((m) => m.includes('without a valid token')).length, 1);
    } finally {
      await hub.stop();
      await fake.close();
    }
  });

  test('a request that arrives before the sign-in is done is refused at once — nothing runs unsigned', async () => {
    const password = 'secret-one';
    const fake = createFakeRedis({ password });
    const { port } = await fake.listen();
    fake.setSilent(true); // the AUTH is never answered, so the client never becomes ready
    const logs = [];
    const redis = new RedisClient({ host: '127.0.0.1', port, password, log: (m) => logs.push(m), commandTimeoutMs: 400 });
    const { server, close } = createHubStoreServer({ redis, token: TOKEN, log: (m) => logs.push(m) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await sleep(150); // by now the AUTH has gone out
      const began = Date.now();
      const r = await request(server.address().port, 'POST', '/pipeline', { body: JSON.stringify([['get', key('k')]]) });
      assert.equal(r.status, 503, r.text);
      assert.ok(Date.now() - began < 300, 'it must not wait for the sign-in');
      assert.ok(fake.calls.some((c) => c[0] === 'auth'));
      assert.ok(!fake.calls.some((c) => c[0] === 'get'), 'the command must not reach Redis unsigned');
      const health = await request(server.address().port, 'GET', '/healthz', { token: null });
      assert.deepEqual(health.json, { ok: false });
      assert.ok(!fake.calls.some((c) => c[0] === 'ping'));
    } finally {
      await close();
      redis.close();
      await fake.close();
    }
  });

  test('healthz asks nothing of the Redis', async () => {
    const { fake, hub } = await start();
    try {
      fake.calls.length = 0;
      assert.deepEqual((await request(hub.port, 'GET', '/healthz', { token: null })).json, { ok: true });
      assert.equal(fake.calls.length, 0);
    } finally {
      await hub.stop();
      await fake.close();
    }
  });

  test('a request cut off while its body is coming is not logged as an internal error', async () => {
    const { fake, hub } = await start();
    try {
      await new Promise((resolve) => {
        const socket = net.connect(hub.port, '127.0.0.1', () => {
          socket.write(
            `POST /pipeline HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n[["get", "dm1:t:`,
          );
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 100);
        });
      });
      await sleep(150);
      assert.ok(!hub.logs.some((m) => m.includes('internal error')), hub.logs.join(' | '));
      assert.deepEqual((await request(hub.port, 'GET', `/get/${enc(key('k'))}`)).json, { result: null });
    } finally {
      await hub.stop();
      await fake.close();
    }
  });
});

// ---------------------------------------------------------------------------

describe('the pieces on their own', () => {
  test('parseRedisUrl: a plain address, a password with reserved characters, a database number', () => {
    assert.deepEqual(parseRedisUrl('redis://127.0.0.1:6379'), { host: '127.0.0.1', port: 6379, password: null, db: 0 });
    assert.deepEqual(parseRedisUrl('redis://:h%40ss%3Aw%2Ford@localhost/15'), { host: 'localhost', port: 6379, password: 'h@ss:w/ord', db: 15 });
    assert.throws(() => parseRedisUrl('redis://127.0.0.1/seven'), /database number/);
    assert.throws(() => parseRedisUrl('http://127.0.0.1:6379'), /redis:\/\//);
    assert.throws(() => parseRedisUrl('not a url'), /not a URL/);
  });

  test('RespReader: however the bytes are cut, the replies come out the same', () => {
    const stream = Buffer.concat([
      Buffer.from('+OK\r\n:42\r\n$-1\r\n*-1\r\n', 'utf8'),
      Buffer.from('$5\r\nfoo\r\n\r\n', 'utf8'),
      Buffer.from('*3\r\n$2\r\na"\r\n$6\r\nhéllo\r\n$2\r\nü\r\n', 'utf8'),
      Buffer.from('-ERR something went wrong\r\n:0\r\n', 'utf8'),
    ]);
    const expected = [
      { t: '+', v: 'OK' },
      { t: ':', v: 42 },
      { t: '$', v: null },
      { t: '*', v: null },
      { t: '$', v: 'foo\r\n' },
      {
        t: '*',
        v: [
          { t: '$', v: 'a"' },
          { t: '$', v: 'héllo' },
          { t: '$', v: 'ü' },
        ],
      },
      { t: '-', v: 'ERR something went wrong' },
      { t: ':', v: 0 },
    ];
    for (let cut = 1; cut < stream.length; cut += 1) {
      const reader = new RespReader();
      reader.push(stream.subarray(0, cut));
      const got = [];
      for (;;) {
        const reply = reader.read();
        if (reply === undefined) break;
        got.push(reply);
      }
      reader.push(stream.subarray(cut));
      for (;;) {
        const reply = reader.read();
        if (reply === undefined) break;
        got.push(reply);
      }
      assert.deepEqual(got, expected, `cut at ${cut}`);
    }
    const one = new RespReader();
    one.push(stream);
    const all = [];
    for (;;) {
      const reply = one.read();
      if (reply === undefined) break;
      all.push(reply);
    }
    assert.deepEqual(all, expected);
    assert.equal(one.buf.length, 0);
  });

  test('RespReader: what it cannot make sense of is an error, not a wrong answer', () => {
    const bad = [
      Buffer.from('?what\r\n', 'utf8'),
      Buffer.from(':twelve\r\n', 'utf8'),
      Buffer.from('$99999999999\r\n', 'utf8'),
      Buffer.from('$99999999\r\nab', 'utf8'),
      Buffer.from('$3\r\nabcXX', 'utf8'),
      Buffer.from('*99999999\r\n', 'utf8'),
      // A length is digits and nothing else: no blank, sign, space, hex or exponent.
      Buffer.from('$\r\n', 'utf8'),
      Buffer.from('$ 5\r\n', 'utf8'),
      Buffer.from('$+5\r\n', 'utf8'),
      Buffer.from('$0x10\r\n', 'utf8'),
      Buffer.from('$1e2\r\n', 'utf8'),
      Buffer.from('*-2\r\n', 'utf8'),
    ];
    for (const bytes of bad) {
      const reader = new RespReader();
      reader.push(bytes);
      assert.throws(() => reader.read(), undefined, bytes.toString('latin1').slice(0, 20));
    }
    // A reply that is merely incomplete is not an error: it waits.
    const waiting = new RespReader();
    waiting.push(Buffer.from('$5\r\nab', 'latin1'));
    assert.equal(waiting.read(), undefined);
  });

  test('the server refuses a token too short to be one', () => {
    assert.throws(() => createHubStoreServer({ redis: null, token: 'short' }), /at least 16/);
    assert.throws(() => createHubStoreServer({ redis: null, token: undefined }), /at least 16/);
  });
});
