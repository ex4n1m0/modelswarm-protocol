'use strict';

/*
 * Tests for deeparzak-relay: real TCP sockets on 127.0.0.1 with ephemeral
 * ports, two (or three) fake apps built on node:http — a held-open download
 * GET per app, POSTs for frame batches. `node --test` runs everything here
 * sequentially in one file; nothing is printed on success beyond the test
 * runner's own output (the relay is created with log: null).
 *
 * The frozen shared test vector (the account-server route is implemented in
 * parallel from the same spec) is asserted byte-exactly in the first test:
 * signing seed, keyId, account, public key, expiry, nonce, signature, and the
 * standard-base64 ticket itself. Every later test signs fresh tickets with
 * the same seed — the relay only ever holds the public half.
 *
 * Note on the buffer-limit test: backpressure (paused sender reading) is
 * allowed to freeze the pending counter below the cap for small bodies —
 * that is the specified stable state. To reach the 2 MiB kill deterministically
 * the test sends one /v1/send body whose Data frames alone exceed 2 MiB.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');

const { createRelay } = require('./relay.js');

// ---------------------------------------------------------------------------
// Frozen shared test vector (signed by the account server's fixture seed).

const SEED_HEX = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const KEY_ID = 1;
const ACCOUNT_STRING = 'acct_test_vector';
const VECTOR_PUBLIC_KEY_HEX = '03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8';
const VECTOR_PUBLIC_KEY_B64 = 'A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=';
const VECTOR_ACCOUNT_HEX = '7e35eda305ad50f3c7afd59b61533c53';
const VECTOR_EXPIRES_UNIX_MS = 1700000000000;
const VECTOR_NONCE = Buffer.from([
  0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27,
  0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f,
]);
// The vector's `publicKey` FIELD (offset 24) is 32 bytes of 0x11 — the
// installation's key, which is NOT the signing key. (A first draft of this
// file copied the signing public key there; the account server's own test
// and a third independent computation both give the values below.)
const VECTOR_SIGNATURE_HEX = '909ba04abde0600c920a32234b6034c15098eb4c758450e6d5aca05afd317e816d7abf7cb979619420729ff9b0e5b8f8668f3d865566c10be83e2b15c745cb0c';
const VECTOR_TICKET_B64 = 'RFpUMQEAAAB+Ne2jBa1Q88ev1ZthUzxTEREREREREREREREREREREREREREREREREREREREREREAaOXPiwEAACAhIiMkJSYnKCkqKywtLi+Qm6BKveBgDJIKMiNLYDTBUJjrTHWEUObVrKBa/TF+gW16v3y5eWGUIHKf+bDluPhmjz2GVWbBC+g+KxXHRcsM';

// ---------------------------------------------------------------------------
// Frame + ticket helpers (mirrors of the wire format under test).

const TICKET_LEN = 144;
const TICKET_MAGIC = Buffer.from([0x44, 0x5a, 0x54, 0x31]); // "DZT1"
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const INSTALL_ID_LEN = 32;

const FRAME_HEADER_LEN = 7;
const FRAME_PING = 1;
const FRAME_PONG = 2;
const FRAME_CALL = 3;
const FRAME_OFFER = 4;
const FRAME_ACCEPT = 5;
const FRAME_REFUSE = 6;
const FRAME_CONNECTED = 7;
const FRAME_DATA = 8;
const FRAME_CLOSE = 9;
const FRAME_NOROUTE = 10;
const FRAME_BYE = 11;

const MAX_DATA_PAYLOAD = 60000;
const SEND_BODY_LIMIT = 4 * 1024 * 1024;
const HELLO_BODY_LIMIT = 64 * 1024;
const BATCH_LIMIT = 256 * 1024; // per-POST batch size used by the fake apps
const EXPIRY_FAR_FUTURE = 4102444800000; // 2100-01-01, always "later" in tests

const PRIVATE_KEY = crypto.createPrivateKey({
  key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(SEED_HEX, 'hex')]),
  format: 'der',
  type: 'pkcs8',
});
const VECTOR_PUBLIC_KEY = Buffer.from(VECTOR_PUBLIC_KEY_HEX, 'hex');
const PUBLIC_KEYS = new Map([[KEY_ID, VECTOR_PUBLIC_KEY]]);

const ACCOUNT_BYTES = Buffer.from(VECTOR_ACCOUNT_HEX, 'hex');
const OTHER_ACCOUNT_BYTES = crypto.createHash('sha256')
  .update('acct_other_vector', 'utf8')
  .digest()
  .subarray(0, 16);

function installId(publicKey) {
  return crypto.createHash('sha256').update(publicKey).digest();
}

function frame(type, conn, payload = Buffer.alloc(0)) {
  const buf = Buffer.allocUnsafe(FRAME_HEADER_LEN + payload.length);
  buf[0] = type;
  buf.writeUInt32LE(conn >>> 0, 1);
  buf.writeUInt16LE(payload.length, 5);
  payload.copy(buf, FRAME_HEADER_LEN);
  return buf;
}

/** Build and sign a 144-byte ticket with the shared fixture seed. */
function makeTicketBytes({
  keyId = KEY_ID,
  flags = 0,
  reserved = 0,
  account = ACCOUNT_BYTES,
  publicKey,
  expiresMs = Date.now() + 10 * 60 * 1000,
  nonce = Buffer.alloc(16),
  corruptSignature = false,
  signWithForeignKey = false,
} = {}) {
  const t = Buffer.alloc(TICKET_LEN);
  TICKET_MAGIC.copy(t, 0);
  t[4] = keyId;
  t[5] = flags;
  t[6] = reserved & 0xff;
  t[7] = (reserved >> 8) & 0xff;
  account.copy(t, 8);
  publicKey.copy(t, 24);
  t.writeBigUInt64LE(BigInt(expiresMs), 56);
  nonce.copy(t, 64);
  const signer = signWithForeignKey
    ? crypto.createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.alloc(32, 0x77)]),
      format: 'der',
      type: 'pkcs8',
    })
    : PRIVATE_KEY;
  const sig = crypto.sign(null, t.subarray(0, 80), signer);
  if (corruptSignature) sig[sig.length - 1] ^= 0x01;
  sig.copy(t, 80);
  return t;
}

/** A distinct installation public key (deterministic per index). */
function publicKeyFor(n) {
  return Buffer.alloc(32, n);
}

// ---------------------------------------------------------------------------
// Fake apps and relay rig.

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeApp(url, ticketBytes) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  const state = { session: null };
  const dls = [];

  function request(path, method, headers, body) {
    return new Promise((resolve, reject) => {
      const req = http.request(url + path, { method, headers, agent }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', (err) => reject(err));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  function consumeDl(dl) {
    while (dl.buf.length >= FRAME_HEADER_LEN) {
      const len = dl.buf.readUInt16LE(5);
      if (dl.buf.length < FRAME_HEADER_LEN + len) return;
      const f = {
        type: dl.buf[0],
        conn: dl.buf.readUInt32LE(1),
        payload: Buffer.from(dl.buf.subarray(FRAME_HEADER_LEN, FRAME_HEADER_LEN + len)),
      };
      dl.buf = Buffer.from(dl.buf.subarray(FRAME_HEADER_LEN + len));
      // Hand the frame to the first matching waiter if one exists (it is then
      // consumed and must NOT stay in dl.frames), otherwise buffer it for a
      // later expectFrame.
      let matched = null;
      for (let i = 0; i < dl.waiters.length; i++) {
        const w = dl.waiters[i];
        if (w.type === null || w.type === f.type) {
          matched = w;
          dl.waiters.splice(i, 1);
          break;
        }
      }
      if (matched) matched.resolve(f);
      else dl.frames.push(f);
    }
  }

  function failWaiters(dl, err) {
    const waiters = dl.waiters.splice(0, dl.waiters.length);
    for (const w of waiters) w.reject(err);
  }

  const app = {
    agent,
    publicKey: ticketBytes ? ticketBytes.subarray(24, 56) : null,
    ticketBytes,
    get session() {
      return state.session;
    },

    async hello({ withHeader = true } = {}) {
      const headers = withHeader && ticketBytes
        ? { 'x-deeparzak-ticket': ticketBytes.toString('base64') }
        : {};
      const r = await request('/v1/hello', 'POST', headers, null);
      if (r.status === 200) state.session = JSON.parse(r.body.toString('utf8')).session;
      return r;
    },

    /** Open the held-open download stream; returns a frame collector. */
    openDl(sessionId = state.session) {
      const dl = { frames: [], waiters: [], buf: Buffer.alloc(0), req: null, res: null };
      dl.head = new Promise((resolveHead) => {
        dl.headResolve = resolveHead;
      });
      dl.closed = new Promise((resolveClose) => {
        dl.closeResolve = resolveClose;
      });
      const req = http.request(url + '/v1/dl', {
        method: 'GET',
        headers: { 'x-deeparzak-session': sessionId },
        agent,
      }, (res) => {
        dl.res = res;
        dl.status = res.statusCode;
        dl.headers = res.headers;
        dl.headResolve(res);
        res.on('data', (c) => {
          dl.buf = Buffer.concat([dl.buf, c]);
          consumeDl(dl);
        });
        res.on('close', () => {
          dl.closeResolve();
          failWaiters(dl, new Error('dl stream closed'));
        });
        res.on('error', () => {});
      });
      dl.req = req;
      req.on('error', () => {}); // aborts are part of the tests
      req.end();
      dl.abort = () => req.destroy();
      dl.pause = () => dl.res && dl.res.pause();
      dl.resume = () => dl.res && dl.res.resume();
      dls.push(dl);
      return dl;
    },

    /** Send a batch of frames, split into POSTs of at most BATCH_LIMIT. */
    async sendFrames(frames, sessionId = state.session) {
      const batches = [];
      let cur = [];
      let size = 0;
      for (const f of frames) {
        if (cur.length > 0 && size + f.length > BATCH_LIMIT) {
          batches.push(Buffer.concat(cur));
          cur = [];
          size = 0;
        }
        cur.push(f);
        size += f.length;
      }
      if (cur.length > 0) batches.push(Buffer.concat(cur));
      let last;
      for (const body of batches) {
        last = await request('/v1/send', 'POST', {
          'x-deeparzak-session': sessionId,
          'content-length': String(body.length),
        }, body);
      }
      return last;
    },

    /** One raw POST with full control over headers/body. */
    sendRaw(headers, body, path = '/v1/send') {
      return request(path, 'POST', headers, body);
    },

    /** All frames in ONE POST body (no batching) — for the 2 MiB kill test. */
    sendSingleBody(frames, sessionId = state.session) {
      const body = Buffer.concat(frames);
      if (body.length > SEND_BODY_LIMIT) throw new Error('test body exceeds the relay cap');
      return request('/v1/send', 'POST', {
        'x-deeparzak-session': sessionId,
        'content-length': String(body.length),
      }, body);
    },

    close() {
      for (const dl of dls) {
        try {
          dl.req.destroy();
        } catch {
          // already gone
        }
      }
      agent.destroy();
    },
  };
  return app;
}

/** Wait for the next frame of the given type (null = any). */
function expectFrame(dl, type, timeoutMs = 4000) {
  const idx = dl.frames.findIndex((f) => type === null || f.type === type);
  if (idx >= 0) return Promise.resolve(dl.frames.splice(idx, 1)[0]);
  return new Promise((resolve, reject) => {
    const w = {
      type,
      resolve: (f) => {
        clearTimeout(timer);
        resolve(f);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    };
    const timer = setTimeout(() => {
      const i = dl.waiters.indexOf(w);
      if (i >= 0) dl.waiters.splice(i, 1);
      reject(new Error(`timeout waiting for frame type ${type}`));
    }, timeoutMs);
    dl.waiters.push(w);
  });
}

/** Assert that no frame of any type arrives within `ms`. */
function expectNoFrame(dl, ms = 200) {
  return new Promise((resolve, reject) => {
    const w = {
      type: null,
      resolve: (f) => {
        clearTimeout(timer);
        reject(new Error(`unexpected frame type ${f.type} arrived`));
      },
      reject: () => {},
    };
    const timer = setTimeout(() => {
      const i = dl.waiters.indexOf(w);
      if (i >= 0) dl.waiters.splice(i, 1);
      resolve();
    }, ms);
    dl.waiters.push(w);
  });
}

/** GET /v1/dl (or any GET) without keeping a collector around. */
function quickGet(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(url + '/v1/dl', { method: 'GET', headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * POST /v1/send written straight onto a TCP socket with NO Content-Length
 * header (explicit chunked encoding) — http.request would auto-fill
 * Content-Length, which is exactly the case this must avoid.
 */
function rawSendWithoutLength(port, sessionHex, body) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('error', reject);
    sock.on('connect', () => {
      const head =
        'POST /v1/send HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${port}\r\n` +
        `x-deeparzak-session: ${sessionHex}\r\n` +
        'transfer-encoding: chunked\r\n' +
        'connection: close\r\n' +
        '\r\n';
      sock.write(head);
      sock.write(Buffer.from(`${body.length.toString(16)}\r\n`));
      sock.write(body);
      sock.write(Buffer.from('\r\n0\r\n\r\n'));
    });
    const timer = setTimeout(() => sock.destroy(new Error('raw request timeout')), 2000);
    sock.on('close', () => {
      clearTimeout(timer);
      const m = /^HTTP\/1\.1 (\d{3})/.exec(Buffer.concat(chunks).toString('latin1'));
      resolve(m ? Number(m[1]) : 0);
    });
  });
}

/**
 * Start a relay on an ephemeral port; `fn` gets { relay, url, app() } and
 * every app plus the relay itself are torn down even on assertion failure.
 */
async function withRelay(opts, fn) {
  const relay = createRelay({ publicKeys: PUBLIC_KEYS, log: null, ...opts });
  const server = relay.server;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const apps = [];
  const ctx = {
    relay,
    server,
    url,
    app(ticketBytes) {
      const a = makeApp(url, ticketBytes);
      apps.push(a);
      return a;
    },
  };
  try {
    await fn(ctx);
  } finally {
    for (const a of apps) a.close();
    await relay.close();
  }
}

/** Open hello + dl for one app and return the dl collector. */
async function bringOnline(ctx, ticketBytes) {
  const app = ctx.app(ticketBytes);
  const hello = await app.hello();
  assert.equal(hello.status, 200);
  const dl = app.openDl();
  const head = await dl.head;
  assert.equal(head.statusCode, 200);
  return { app, dl };
}

/**
 * Drive Call -> Offer -> Accept -> Connected between two online apps and
 * assert every field of every hop. Returns { a, b } conn ids.
 */
async function connectPair(appA, dlA, ticketA, appB, dlB, ticketB, connA = 5) {
  const call = await appA.sendFrames([
    frame(FRAME_CALL, connA, Buffer.concat([installId(appB.publicKey), ticketA])),
  ]);
  assert.equal(call.status, 200);
  const offer = await expectFrame(dlB, FRAME_OFFER);
  assert.notEqual(offer.conn, 0);
  assert.ok(offer.payload.subarray(0, INSTALL_ID_LEN).equals(installId(appA.publicKey)), 'Offer carries the caller install id');
  assert.ok(offer.payload.subarray(INSTALL_ID_LEN).equals(ticketA), 'Offer carries the caller ticket verbatim');
  const accepted = await appB.sendFrames([frame(FRAME_ACCEPT, offer.conn, ticketB)]);
  assert.equal(accepted.status, 200);
  const connected = await expectFrame(dlA, FRAME_CONNECTED);
  assert.equal(connected.conn, connA);
  assert.ok(connected.payload.subarray(0, INSTALL_ID_LEN).equals(installId(appB.publicKey)), 'Connected carries the target install id');
  assert.ok(connected.payload.subarray(INSTALL_ID_LEN).equals(ticketB), 'Connected carries the target ticket verbatim');
  return { a: connA, b: offer.conn };
}

// ---------------------------------------------------------------------------
// Tests.

test('shared test vector: derived constants are byte-exact and the signature verifies', () => {
  const spki = crypto.createPublicKey(PRIVATE_KEY).export({ format: 'der', type: 'spki' });
  const publicKey = spki.subarray(spki.length - 32);
  assert.equal(publicKey.length, 32);
  assert.equal(publicKey.toString('hex'), VECTOR_PUBLIC_KEY_HEX);
  assert.equal(publicKey.toString('base64'), VECTOR_PUBLIC_KEY_B64);

  const account = crypto.createHash('sha256').update(ACCOUNT_STRING, 'utf8').digest().subarray(0, 16);
  assert.equal(account.toString('hex'), VECTOR_ACCOUNT_HEX);

  const t = Buffer.alloc(TICKET_LEN);
  TICKET_MAGIC.copy(t, 0);
  t[4] = KEY_ID;
  t[5] = 0;
  t[6] = 0;
  t[7] = 0;
  account.copy(t, 8);
  Buffer.alloc(32, 0x11).copy(t, 24);
  t.writeBigUInt64LE(BigInt(VECTOR_EXPIRES_UNIX_MS), 56);
  VECTOR_NONCE.copy(t, 64);
  const sig = crypto.sign(null, t.subarray(0, 80), PRIVATE_KEY);
  assert.equal(sig.toString('hex'), VECTOR_SIGNATURE_HEX);
  sig.copy(t, 80);
  assert.equal(t.toString('base64'), VECTOR_TICKET_B64);

  // The relay's verification path (raw key -> SPKI DER -> crypto.verify)
  // accepts exactly this ticket.
  const spkiWrapped = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
    format: 'der',
    type: 'spki',
  });
  assert.equal(crypto.verify(null, t.subarray(0, 80), spkiWrapped, sig), true);
});

test('hello accepts a vector-key ticket with fresh expiry; dl headers and session shape', async () => {
  await withRelay({}, async (ctx) => {
    const ticket = makeTicketBytes({ publicKey: VECTOR_PUBLIC_KEY });
    const app = ctx.app(ticket);
    const r = await app.hello();
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body.toString('utf8'));
    assert.deepEqual(Object.keys(body).sort(), ['session']);
    assert.match(body.session, /^[0-9a-f]{64}$/);

    const dl = app.openDl();
    const head = await dl.head;
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers['content-type'], 'application/octet-stream');
    assert.equal(head.headers['cache-control'], 'no-store');
    assert.equal(head.headers['x-content-type-options'], 'nosniff');
    assert.equal(head.headers['transfer-encoding'], 'chunked');

    // Ping roundtrip proves the stream really is live end to end.
    await app.sendFrames([frame(FRAME_PING, 0)]);
    const pong = await expectFrame(dl, FRAME_PONG);
    assert.equal(pong.conn, 0);
    assert.equal(pong.payload.length, 0);
  });
});

test('hello refuses bad signature, truncated, expired, flags, reserved, unknown keyId; malformed headers 400', async () => {
  await withRelay({}, async (ctx) => {
    const pk = VECTOR_PUBLIC_KEY;
    const refuse = (r) => {
      assert.equal(r.status, 401);
      assert.deepEqual(JSON.parse(r.body.toString('utf8')), { error: 'ticket' });
    };

    refuse(await ctx.app(makeTicketBytes({ publicKey: pk, corruptSignature: true })).hello());
    refuse(await ctx.app(makeTicketBytes({ publicKey: pk }).subarray(0, TICKET_LEN - 1)).hello());
    refuse(await ctx.app(makeTicketBytes({ publicKey: pk, expiresMs: Date.now() - 1000 })).hello());
    refuse(await ctx.app(makeTicketBytes({ publicKey: pk, flags: 1 })).hello());
    refuse(await ctx.app(makeTicketBytes({ publicKey: pk, reserved: 0x0100 })).hello());
    refuse(await ctx.app(makeTicketBytes({ publicKey: pk, keyId: 9 })).hello());
    refuse(await ctx.app(makeTicketBytes({ publicKey: pk, signWithForeignKey: true })).hello());

    // Missing header -> 400.
    const noHeader = await ctx.app(null).hello({ withHeader: false });
    assert.equal(noHeader.status, 400);

    // Header that is not standard base64 -> 400.
    const app = ctx.app(makeTicketBytes({ publicKey: pk }));
    const garbage = await new Promise((resolve, reject) => {
      const req = http.request(ctx.url + '/v1/hello', {
        method: 'POST',
        headers: { 'x-deeparzak-ticket': '!!!not-base64!!!', 'content-length': 0 },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(garbage.status, 400);
  });
});

test('hello body must be empty; a 64 KiB+ body gets 413', async () => {
  await withRelay({}, async (ctx) => {
    const ticket = makeTicketBytes({ publicKey: VECTOR_PUBLIC_KEY });
    const app = ctx.app(ticket);
    const ticketHeader = { 'x-deeparzak-ticket': ticket.toString('base64') };

    const small = await app.sendRaw({ ...ticketHeader, 'content-length': 1 }, Buffer.from('x'), '/v1/hello');
    assert.equal(small.status, 400);

    const big = await app.sendRaw(
      { ...ticketHeader, 'content-length': String(HELLO_BODY_LIMIT + 1) },
      Buffer.alloc(HELLO_BODY_LIMIT + 1),
      '/v1/hello',
    );
    assert.equal(big.status, 413);

    // No seat was created by those failed hellos: dl is 401.
    assert.equal(await quickGet(ctx.url, { 'x-deeparzak-session': 'ff'.repeat(32) }), 401);
  });
});

test('a second hello for the same public key replaces the old seat', async () => {
  await withRelay({}, async (ctx) => {
    const ticket1 = makeTicketBytes({ publicKey: VECTOR_PUBLIC_KEY, nonce: Buffer.alloc(16, 1) });
    const ticket2 = makeTicketBytes({ publicKey: VECTOR_PUBLIC_KEY, nonce: Buffer.alloc(16, 2) });
    const app = ctx.app(ticket1);
    assert.equal((await app.hello()).status, 200);
    const s1 = app.session;
    const dl1 = app.openDl();
    await dl1.head;

    // Replace the seat with a second hello of the same installation.
    app.ticketBytes = ticket2;
    assert.equal((await app.hello()).status, 200);
    const s2 = app.session;
    assert.notEqual(s1, s2);

    // The old download stream was ended, the old session is gone everywhere.
    await dl1.closed;
    assert.equal(await quickGet(ctx.url, { 'x-deeparzak-session': s1 }), 401);
    const oldSend = await app.sendFrames([frame(FRAME_PING, 0)], s1);
    assert.equal(oldSend.status, 401);

    // The new seat works.
    const dl2 = app.openDl();
    assert.equal((await dl2.head).statusCode, 200);
  });
});

test('hello rate limit: the 31st hello from one IP within a minute gets 429, then recovers', async () => {
  let clock = 1700000000000;
  await withRelay({ now: () => clock }, async (ctx) => {
    const ticket = makeTicketBytes({ publicKey: VECTOR_PUBLIC_KEY, expiresMs: EXPIRY_FAR_FUTURE });
    const app = ctx.app(ticket);
    for (let i = 0; i < 30; i++) {
      const r = await app.hello();
      assert.equal(r.status, 200, `hello ${i + 1} should pass`);
    }
    assert.equal((await app.hello()).status, 429);
    assert.equal((await app.hello()).status, 429);

    clock += 61 * 1000; // outside the sliding window
    assert.equal((await app.hello()).status, 200);
  });
});

test('session table full: 503 for a new seat, replacement still allowed', async () => {
  await withRelay({ maxSessions: 1 }, async (ctx) => {
    const app1 = ctx.app(makeTicketBytes({ publicKey: publicKeyFor(1) }));
    assert.equal((await app1.hello()).status, 200);
    const app2 = ctx.app(makeTicketBytes({ publicKey: publicKeyFor(2) }));
    const full = await app2.hello();
    assert.equal(full.status, 503);

    // Replacing the SAME seat is not table growth and must still succeed.
    const app1b = ctx.app(makeTicketBytes({ publicKey: publicKeyFor(1), nonce: Buffer.alloc(16, 9) }));
    assert.equal((await app1b.hello()).status, 200);
  });
});

test('call -> offer -> accept -> connected carries exact fields', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 5);
    assert.ok(conns.b > 0);

    // Data flows both ways on the mapped ids.
    await a.app.sendFrames([frame(FRAME_DATA, conns.a, Buffer.from('hello-b'))]);
    const d1 = await expectFrame(b.dl, FRAME_DATA);
    assert.equal(d1.conn, conns.b);
    assert.equal(d1.payload.toString('utf8'), 'hello-b');
    await b.app.sendFrames([frame(FRAME_DATA, conns.b, Buffer.from('hello-a'))]);
    const d2 = await expectFrame(a.dl, FRAME_DATA);
    assert.equal(d2.conn, conns.a);
    assert.equal(d2.payload.toString('utf8'), 'hello-a');
  });
});

test('300 frames one way and 200 the other arrive unchanged and in order', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 7);

    const sentAB = [];
    const framesAB = [];
    for (let i = 0; i < 300; i++) {
      const payload = crypto.randomBytes(crypto.randomInt(0, MAX_DATA_PAYLOAD + 1));
      sentAB.push(payload);
      framesAB.push(frame(FRAME_DATA, conns.a, payload));
    }
    const sentBA = [];
    const framesBA = [];
    for (let i = 0; i < 200; i++) {
      const payload = crypto.randomBytes(crypto.randomInt(0, MAX_DATA_PAYLOAD + 1));
      sentBA.push(payload);
      framesBA.push(frame(FRAME_DATA, conns.b, payload));
    }
    const sendA = a.app.sendFrames(framesAB);
    const sendB = b.app.sendFrames(framesBA);

    const gotAB = [];
    while (gotAB.length < sentAB.length) {
      const f = await expectFrame(b.dl, FRAME_DATA);
      assert.equal(f.conn, conns.b);
      gotAB.push(f.payload);
    }
    const gotBA = [];
    while (gotBA.length < sentBA.length) {
      const f = await expectFrame(a.dl, FRAME_DATA);
      assert.equal(f.conn, conns.a);
      gotBA.push(f.payload);
    }
    await Promise.all([sendA, sendB]);

    assert.equal(gotAB.length, 300);
    assert.equal(gotBA.length, 200);
    for (let i = 0; i < 300; i++) assert.ok(gotAB[i].equals(sentAB[i]), `A->B frame ${i} byte-exact and in order`);
    for (let i = 0; i < 200; i++) assert.ok(gotBA[i].equals(sentBA[i]), `B->A frame ${i} byte-exact and in order`);
  });
});

test('a peer that keeps up is never cut, whatever size the bodies are', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 9);

    // The real app sends up to 4 MiB per body (69 frames), and on a healthy
    // stream Node's write() says false to every 60 KB frame (the socket's
    // watermark is 16 KiB) and 'drain' only once the whole body is flushed.
    // Two full bodies, then more: nothing of this waits in the relay.
    const chunk = Buffer.alloc(MAX_DATA_PAYLOAD, 0x5a);
    const frames = [];
    for (let i = 0; i < 69; i += 1) frames.push(frame(FRAME_DATA, conns.a, chunk));
    const body = Buffer.concat(frames);
    let arrived = 0;
    const count = async () => {
      while (arrived < 158) {
        const f = await expectFrame(b.dl, FRAME_DATA);
        assert.equal(f.conn, conns.b);
        assert.ok(f.payload.equals(chunk), `frame ${arrived} arrived whole`);
        arrived += 1;
      }
    };
    const reading = count();
    assert.equal((await a.app.sendSingleBody(frames)).status, 200);
    assert.equal((await a.app.sendSingleBody(frames)).status, 200);
    const last = [];
    for (let i = 0; i < 20; i += 1) last.push(frame(FRAME_DATA, conns.a, chunk));
    assert.equal((await a.app.sendFrames(last)).status, 200);
    await reading;
    await expectNoFrame(a.dl, 400);
    assert.equal(body.length > 2 * 1024 * 1024, true, 'one body is past 2 MiB');
    // And the pair still carries both ways.
    await b.app.sendFrames([frame(FRAME_DATA, conns.b, Buffer.from('still open'))]);
    assert.equal((await expectFrame(a.dl, FRAME_DATA)).payload.toString('utf8'), 'still open');
  });
});

test('refuse is forwarded with the reason and the pair is forgotten', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    await a.app.sendFrames([frame(FRAME_CALL, 5, Buffer.concat([installId(b.app.publicKey), ticketA]))]);
    const offer = await expectFrame(b.dl, FRAME_OFFER);
    const refused = await b.app.sendFrames([frame(FRAME_REFUSE, offer.conn, Buffer.from([2]))]);
    assert.equal(refused.status, 200);
    const fwd = await expectFrame(a.dl, FRAME_REFUSE);
    assert.equal(fwd.conn, 5);
    assert.deepEqual([...fwd.payload], [2]);

    // The pair is forgotten: Data on it is ignored, both sessions live on.
    await a.app.sendFrames([frame(FRAME_DATA, 5, Buffer.from('ghost'))]);
    await expectNoFrame(b.dl);
    await a.app.sendFrames([frame(FRAME_PING, 0)]);
    assert.equal((await expectFrame(a.dl, FRAME_PONG)).type, FRAME_PONG);
  });
});

test('no-route reason 1: target offline and self-call', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const bApp = ctx.app(ticketB);
    assert.equal((await bApp.hello()).status, 200); // hello but NO download stream -> offline

    const r1 = await a.app.sendFrames([frame(FRAME_CALL, 11, Buffer.concat([installId(bApp.publicKey), ticketA]))]);
    assert.equal(r1.status, 200);
    const nr1 = await expectFrame(a.dl, FRAME_NOROUTE);
    assert.equal(nr1.conn, 11);
    assert.deepEqual([...nr1.payload], [1]);

    // An installation may not call itself.
    const r2 = await a.app.sendFrames([frame(FRAME_CALL, 12, Buffer.concat([installId(a.app.publicKey), ticketA]))]);
    assert.equal(r2.status, 200);
    const nr2 = await expectFrame(a.dl, FRAME_NOROUTE);
    assert.equal(nr2.conn, 12);
    assert.deepEqual([...nr2.payload], [1]);

    // A completely unknown install id is also "not online".
    const r3 = await a.app.sendFrames([frame(FRAME_CALL, 13, Buffer.concat([Buffer.alloc(32, 0xee), ticketA]))]);
    assert.equal(r3.status, 200);
    const nr3 = await expectFrame(a.dl, FRAME_NOROUTE);
    assert.deepEqual([...nr3.payload], [1]);
  });
});

test('no-route reason 2: different account', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2), account: OTHER_ACCOUNT_BYTES });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB); // online, but another account

    const r = await a.app.sendFrames([frame(FRAME_CALL, 21, Buffer.concat([installId(b.app.publicKey), ticketA]))]);
    assert.equal(r.status, 200);
    const nr = await expectFrame(a.dl, FRAME_NOROUTE);
    assert.equal(nr.conn, 21);
    assert.deepEqual([...nr.payload], [2]);
  });
});

test('close is forwarded and the pair is dropped on both sides', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 9);

    await a.app.sendFrames([frame(FRAME_CLOSE, conns.a, Buffer.from([0]))]);
    const fwd = await expectFrame(b.dl, FRAME_CLOSE);
    assert.equal(fwd.conn, conns.b);
    assert.deepEqual([...fwd.payload], [0]);

    // Dropped both ways: further Data on the old ids is ignored everywhere.
    await a.app.sendFrames([frame(FRAME_DATA, conns.a, Buffer.from('stale'))]);
    await expectNoFrame(b.dl);
    await b.app.sendFrames([frame(FRAME_DATA, conns.b, Buffer.from('stale'))]);
    await expectNoFrame(a.dl);
    // Both sessions still alive (ping/pong on each own stream).
    await a.app.sendFrames([frame(FRAME_PING, 0)]);
    assert.equal((await expectFrame(a.dl, FRAME_PONG)).type, FRAME_PONG);
  });
});

test("when one app's download stream ends the peer gets Close reason 1 and the session is removed", async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 3);

    a.app.close(); // destroys A's sockets: its dl stream ends abruptly
    const left = await expectFrame(b.dl, FRAME_CLOSE);
    assert.equal(left.conn, conns.b);
    assert.deepEqual([...left.payload], [1]);

    // A's session is gone: dl and send both 401.
    assert.equal(await quickGet(ctx.url, { 'x-deeparzak-session': a.app.session }), 401);
    const sendAgain = await b.app.sendFrames([frame(FRAME_PING, 0)], a.app.session);
    assert.equal(sendAgain.status, 401);
    // B survives.
    await b.app.sendFrames([frame(FRAME_PING, 0)]);
    assert.equal((await expectFrame(b.dl, FRAME_PONG)).type, FRAME_PONG);
  });
});

test('overlapping /v1/send bodies are not scrambled: strict start order', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 4);

    const total = 200;
    const seqPayload = (n) => {
      const p = Buffer.alloc(8 + 200);
      p.writeUInt32LE(n, 0);
      crypto.randomBytes(200).copy(p, 8);
      return p;
    };
    const mk = (from, to) => {
      const fs = [];
      for (let n = from; n < to; n++) fs.push(frame(FRAME_DATA, conns.a, seqPayload(n)));
      return fs;
    };

    // Fire the first POST, start the second while the first is in flight.
    const p1 = a.app.sendFrames(mk(0, 100));
    await sleep(10);
    const p2 = a.app.sendFrames(mk(100, total));
    const r1 = await p1;
    const r2 = await p2;
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    for (let n = 0; n < total; n++) {
      const f = await expectFrame(b.dl, FRAME_DATA);
      assert.equal(f.conn, conns.b);
      assert.equal(f.payload.readUInt32LE(0), n, `frame ${n} in order`);
    }
  });
});

test("ping is answered with pong on the pinger's own stream; a pong is never answered", async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);

    await a.app.sendFrames([frame(FRAME_PING, 0)]);
    const pongA = await expectFrame(a.dl, FRAME_PONG);
    assert.equal(pongA.conn, 0);
    await b.app.sendFrames([frame(FRAME_PING, 0)]);
    const pongB = await expectFrame(b.dl, FRAME_PONG);
    assert.equal(pongB.conn, 0);

    // An app-sent Pong is never answered with anything.
    await a.app.sendFrames([frame(FRAME_PONG, 0)]);
    await expectNoFrame(a.dl);
    await expectNoFrame(b.dl);
  });
});

test('a Data payload over 60000 bytes ends the session: 400, dl closed, peer told reason 1', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 6);

    const oversized = await a.app.sendFrames([frame(FRAME_DATA, conns.a, Buffer.alloc(MAX_DATA_PAYLOAD + 1))]);
    assert.equal(oversized.status, 400);

    await a.dl.closed; // A's download stream was closed by the relay
    const left = await expectFrame(b.dl, FRAME_CLOSE);
    assert.equal(left.conn, conns.b);
    assert.deepEqual([...left.payload], [1]);

    const again = await a.app.sendFrames([frame(FRAME_PING, 0)]);
    assert.equal(again.status, 401);
  });
});

test('unknown conn ids: Accept/Refuse/Data/Close are ignored with 200 and the session lives', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);

    const bodies = [
      frame(FRAME_DATA, 999, Buffer.from('x')),
      frame(FRAME_ACCEPT, 999, ticketA),
      frame(FRAME_REFUSE, 999, Buffer.from([1])),
      frame(FRAME_CLOSE, 999, Buffer.from([0])),
    ];
    for (const body of bodies) {
      const r = await a.app.sendFrames([body]);
      assert.equal(r.status, 200);
    }
    await expectNoFrame(b.dl);
    await expectNoFrame(a.dl);
    await a.app.sendFrames([frame(FRAME_PING, 0)]);
    assert.equal((await expectFrame(a.dl, FRAME_PONG)).type, FRAME_PONG);
  });
});

test('incoming/outgoing conn id collision is handled by renumbering', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const ticketC = makeTicketBytes({ publicKey: publicKeyFor(3) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const c = await bringOnline(ctx, ticketC);

    // B calls C with its OUTGOING conn id 7 (open after C accepts).
    const bc = await connectPair(b.app, b.dl, ticketB, c.app, c.dl, ticketC, 7);
    // A now calls B; the relay must give B an INCOMING id that avoids B's
    // own outgoing 7 (and 0).
    const ab = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 7);
    assert.notEqual(ab.b, bc.a, 'incoming id was renumbered away from the outgoing id');
    assert.notEqual(ab.b, 0);

    // Routing stays exact on both of B's connections.
    await a.app.sendFrames([frame(FRAME_DATA, ab.a, Buffer.from('a2b'))]);
    const d1 = await expectFrame(b.dl, FRAME_DATA);
    assert.equal(d1.conn, ab.b);
    assert.equal(d1.payload.toString('utf8'), 'a2b');
    await b.app.sendFrames([frame(FRAME_DATA, ab.b, Buffer.from('b2a'))]);
    const d2 = await expectFrame(a.dl, FRAME_DATA);
    assert.equal(d2.conn, ab.a);
    assert.equal(d2.payload.toString('utf8'), 'b2a');
    await b.app.sendFrames([frame(FRAME_DATA, bc.a, Buffer.from('b2c'))]);
    const d3 = await expectFrame(c.dl, FRAME_DATA);
    assert.equal(d3.conn, bc.b);
    assert.equal(d3.payload.toString('utf8'), 'b2c');
  });
});

test('past the per-session connection limit: NoRoute reason 4, and a closed pair makes room', async () => {
  await withRelay({ maxPairsPerSession: 3 }, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);

    for (let i = 1; i <= 3; i++) {
      const r = await a.app.sendFrames([frame(FRAME_CALL, i, Buffer.concat([installId(b.app.publicKey), ticketA]))]);
      assert.equal(r.status, 200);
      const offer = await expectFrame(b.dl, FRAME_OFFER);
      assert.ok(offer.conn > 0);
    }
    const fourth = await a.app.sendFrames([frame(FRAME_CALL, 4, Buffer.concat([installId(b.app.publicKey), ticketA]))]);
    assert.equal(fourth.status, 200);
    const nr = await expectFrame(a.dl, FRAME_NOROUTE);
    assert.equal(nr.conn, 4);
    assert.deepEqual([...nr.payload], [4]);
    // One pair closed: its place is free again.
    await a.app.sendFrames([frame(FRAME_CLOSE, 1, Buffer.from([0]))]);
    await expectFrame(b.dl, FRAME_CLOSE);
    const again = await a.app.sendFrames([frame(FRAME_CALL, 4, Buffer.concat([installId(b.app.publicKey), ticketA]))]);
    assert.equal(again.status, 200);
    const offer = await expectFrame(b.dl, FRAME_OFFER);
    assert.ok(offer.conn > 0);
    assert.equal(ctx.relay.counters.noRoutes, 1, 'the second fourth call was routed, not refused');
  });
});

test('/v1/send caps: over 4 MiB -> 413, missing Content-Length -> 400, unknown session -> 401 (send and dl)', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const a = await bringOnline(ctx, ticketA);

    const big = await a.app.sendRaw({
      'x-deeparzak-session': a.app.session,
      'content-length': String(SEND_BODY_LIMIT + 10),
    }, Buffer.alloc(SEND_BODY_LIMIT + 10));
    assert.equal(big.status, 413);

    // No Content-Length header (raw chunked request): the relay requires an
    // explicit length.
    const noLenStatus = await rawSendWithoutLength(ctx.server.address().port, a.app.session, Buffer.alloc(16));
    assert.equal(noLenStatus, 400);

    const ghost = 'ab'.repeat(32);
    const sendGhost = await a.app.sendFrames([frame(FRAME_PING, 0)], ghost);
    assert.equal(sendGhost.status, 401);
    assert.equal(await quickGet(ctx.url, { 'x-deeparzak-session': ghost }), 401);

    // The 413/400 refusals were not protocol violations: A's session lives.
    await a.app.sendFrames([frame(FRAME_PING, 0)]);
    assert.equal((await expectFrame(a.dl, FRAME_PONG)).type, FRAME_PONG);
  });
});

test('a computer that stops taking its bytes: the pair is closed with reason 3, both sides told', async () => {
  await withRelay({ stallMs: 300 }, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 2);

    b.dl.pause(); // B stops reading its download stream
    // Bodies of 48 x 60KB Data (~2.88 MiB each, under the 4 MiB body cap), one
    // after the other, until the close. How much the sockets themselves hold
    // differs from one machine to the next, so it takes one body or a few:
    // once B's stream has more than the relay holds back and the sockets take
    // nothing for stallMs, the pair is killed with reason 3.
    const chunk = Buffer.alloc(MAX_DATA_PAYLOAD);
    const frames = [];
    for (let i = 0; i < 48; i += 1) frames.push(frame(FRAME_DATA, conns.a, chunk));
    let closeA = null;
    for (let body = 0; body < 8 && !closeA; body += 1) {
      const status = (await a.app.sendSingleBody(frames)).status;
      assert.equal(status, 200, `body ${body + 1} answered`);
      closeA = await expectFrame(a.dl, FRAME_CLOSE, 1000).catch(() => null);
    }
    assert.ok(closeA, 'the stalled pair is closed within a few bodies');
    assert.equal(closeA.conn, conns.a);
    assert.deepEqual([...closeA.payload], [3]);
    assert.equal(ctx.relay.counters.stalledPairs, 1);

    b.dl.resume();
    const closeB = await expectFrame(b.dl, FRAME_CLOSE, 8000);
    assert.equal(closeB.conn, conns.b);
    assert.deepEqual([...closeB.payload], [3]);

    // Pair is gone on both sides; both sessions still alive.
    await a.app.sendFrames([frame(FRAME_PING, 0)]);
    assert.equal((await expectFrame(a.dl, FRAME_PONG)).type, FRAME_PONG);
    await b.app.sendFrames([frame(FRAME_PING, 0)]);
    assert.equal((await expectFrame(b.dl, FRAME_PONG)).type, FRAME_PONG);
    // What A still sends for the dead pair is ignored, not a violation.
    const late = await a.app.sendFrames([frame(FRAME_DATA, conns.a, Buffer.from('too late'))]);
    assert.equal(late.status, 200);
    assert.equal(ctx.relay.counters.stalledPairs, 1, 'no second close');
  });
});

test('a slow computer that keeps taking its bytes is never cut', async () => {
  await withRelay({ stallMs: 300 }, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 3);

    // B reads in a pattern — 24 frames, then a pause shorter than stallMs —
    // while A sends three full bodies, far more than the relay holds back
    // for one computer.
    const chunk = Buffer.alloc(MAX_DATA_PAYLOAD, 0x33);
    const frames = [];
    for (let i = 0; i < 69; i += 1) frames.push(frame(FRAME_DATA, conns.a, chunk));
    let arrived = 0;
    const reading = (async () => {
      for (let i = 0; i < 207; i += 1) {
        const f = await expectFrame(b.dl, FRAME_DATA);
        assert.equal(f.conn, conns.b);
        assert.ok(f.payload.equals(chunk), `frame ${i} arrived whole`);
        arrived += 1;
        if (i % 24 === 23) {
          b.dl.pause();
          await sleep(100);
          b.dl.resume();
        }
      }
    })();
    const sending = (async () => {
      for (let body = 0; body < 3; body += 1) {
        const r = await a.app.sendSingleBody(frames);
        assert.equal(r.status, 200);
      }
    })();
    await Promise.all([reading, sending]);
    assert.equal(arrived, 207, 'every frame of the three bodies arrived');
    await expectNoFrame(a.dl, 700);
    assert.equal(ctx.relay.counters.stalledPairs, 0);
    assert.equal(ctx.relay.counters.dataForwarded, 207);
  });
});

test('the hello rate limit counts computers, not the proxy: X-Forwarded-For from this machine is believed', async () => {
  await withRelay({}, async (ctx) => {
    const ticket = makeTicketBytes({ publicKey: VECTOR_PUBLIC_KEY, expiresMs: EXPIRY_FAR_FUTURE });
    const app = ctx.app(ticket);
    const helloAs = (address) =>
      app.sendRaw(
        { 'x-deeparzak-ticket': ticket.toString('base64'), 'x-forwarded-for': address },
        null,
        '/v1/hello',
      );
    // Thirty hellos "from" one address: the limit is reached...
    for (let i = 0; i < 30; i += 1) assert.equal((await helloAs('203.0.113.7')).status, 200);
    assert.equal((await helloAs('203.0.113.7')).status, 429);
    // ...and another address behind the same proxy is not affected. The proxy
    // appends the address it saw, so only the last entry is that one.
    assert.equal((await helloAs('198.51.100.9')).status, 200);
    assert.equal((await helloAs('203.0.113.7, 198.51.100.9')).status, 200);
    // An address the client put in front of the proxy's changes nothing.
    assert.equal((await helloAs('192.0.2.1, 203.0.113.7')).status, 429);
  });
});

test('a fifth /v1/send of one session still being read is refused with 429', async () => {
  await withRelay({}, async (ctx) => {
    const a = await bringOnline(ctx, makeTicketBytes({ publicKey: publicKeyFor(1) }));
    const body = frame(FRAME_PING, 0);
    const heads = { 'x-deeparzak-session': a.app.session, 'content-length': String(body.length) };
    // Four requests that have started their body and not finished it.
    const held = [];
    for (let i = 0; i < 4; i += 1) {
      const answer = new Promise((resolve, reject) => {
        const req = http.request(
          ctx.url + '/v1/send',
          { method: 'POST', headers: heads },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        );
        req.on('error', reject);
        req.write(body.subarray(0, 1));
        held.push(req);
      });
      held.push(answer);
    }
    await sleep(150); // let the relay see all four
    const fifth = await a.app.sendRaw(heads, body);
    assert.equal(fifth.status, 429);
    assert.equal(ctx.relay.counters.sendTooMany, 1);
    for (let i = 0; i < 4; i += 1) held[i * 2].end(body.subarray(1));
    const statuses = await Promise.all([held[1], held[3], held[5], held[7]]);
    assert.deepEqual(statuses, [200, 200, 200, 200]);
    // Their four pings arrived together, so one Pong answered them all (at
    // most one a while per session); the refused one's frame never ran.
    assert.equal((await expectFrame(a.dl, FRAME_PONG)).type, FRAME_PONG);
    await expectNoFrame(a.dl, 200);
    assert.equal(ctx.relay.counters.pingIn, 4);
    assert.equal(ctx.relay.counters.pongOut, 1);
  });
});

test('relay.close() tells both sides Close reason 2 and ends the streams', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 8);

    const closeA = expectFrame(a.dl, FRAME_CLOSE);
    const closeB = expectFrame(b.dl, FRAME_CLOSE);
    await ctx.relay.close();
    const fa = await closeA;
    const fb = await closeB;
    assert.equal(fa.conn, conns.a);
    assert.deepEqual([...fa.payload], [2]);
    assert.equal(fb.conn, conns.b);
    assert.deepEqual([...fb.payload], [2]);
    await a.dl.closed;
    await b.dl.closed;
  });
});

test('a public key of zero bytes is refused at start: it would verify anything', () => {
  assert.throws(
    () => createRelay({ publicKeys: new Map([[KEY_ID, Buffer.alloc(32)]]) }),
    /all zeros/,
  );
  // Two keys, one of them zeros: still refused (the list is checked whole).
  assert.throws(
    () => createRelay({ publicKeys: new Map([[KEY_ID, VECTOR_PUBLIC_KEY], [9, Buffer.alloc(32)]]) }),
    /id 9 is all zeros/,
  );
});

test('a session that posts nothing but Pings and does not read gets one Pong, not four thousand', async () => {
  await withRelay({}, async (ctx) => {
    const a = await bringOnline(ctx, makeTicketBytes({ publicKey: publicKeyFor(1) }));
    // Its stream is not read: what the relay writes stays queued. (Answered
    // one for one, this grew the relay's memory for as long as the pings came.)
    a.dl.pause();
    const pings = [];
    for (let i = 0; i < 4000; i += 1) pings.push(frame(FRAME_PING, 0));
    assert.equal((await a.app.sendSingleBody(pings)).status, 200);
    await sleep(300);
    a.dl.resume();
    await sleep(300);
    const pongs = a.dl.frames.filter((f) => f.type === FRAME_PONG).length;
    assert.ok(pongs >= 1 && pongs <= 2, `answered ${pongs} times for 4000 pings`);
    assert.equal(ctx.relay.counters.pingIn, 4000);
    assert.equal(ctx.relay.counters.pongOut, pongs);
  });
});

test('a pair left pending is dropped after a while, both sides are told, and its room is given back', async () => {
  await withRelay({ pendingMs: 300, maxPairsPerSession: 1 }, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const call = (conn) =>
      a.app.sendFrames([frame(FRAME_CALL, conn, Buffer.concat([installId(b.app.publicKey), ticketA]))]);
    // A calls; B never answers.
    assert.equal((await call(5)).status, 200);
    const offer = await expectFrame(b.dl, FRAME_OFFER);
    // While it is pending the pair takes the session's whole allowance.
    assert.equal((await call(6)).status, 200);
    assert.equal((await expectFrame(a.dl, FRAME_NOROUTE)).payload[0], 4);
    // After the wait both are told the connection did not hold.
    const closedA = await expectFrame(a.dl, FRAME_CLOSE, 3000);
    assert.equal(closedA.conn, 5);
    assert.deepEqual([...closedA.payload], [0]);
    const closedB = await expectFrame(b.dl, FRAME_CLOSE, 3000);
    assert.equal(closedB.conn, offer.conn);
    assert.equal(ctx.relay.counters.stalePairs, 1);
    // And the allowance is A's again.
    await sleep(100);
    assert.equal((await call(7)).status, 200);
    const again = await expectFrame(b.dl, FRAME_OFFER, 3000);
    assert.notEqual(again.conn, 0);
  });
});

test("an Accept whose ticket ran out does not stay pending: both are told, and the next call goes through", async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const call = () =>
      a.app.sendFrames([frame(FRAME_CALL, 5, Buffer.concat([installId(b.app.publicKey), ticketA]))]);
    assert.equal((await call()).status, 200);
    const offer = await expectFrame(b.dl, FRAME_OFFER);
    const spent = makeTicketBytes({ publicKey: publicKeyFor(2), expiresMs: Date.now() - 1000 });
    assert.equal((await b.app.sendFrames([frame(FRAME_ACCEPT, offer.conn, spent)])).status, 200);
    const closedA = await expectFrame(a.dl, FRAME_CLOSE);
    assert.equal(closedA.conn, 5);
    assert.deepEqual([...closedA.payload], [0]);
    const closedB = await expectFrame(b.dl, FRAME_CLOSE);
    assert.equal(closedB.conn, offer.conn);
    assert.equal(ctx.relay.counters.acceptBadTicket, 1);
    await expectNoFrame(a.dl, 150);
    // The pair is gone, not kept: the same call connects once B is ready.
    assert.equal((await call()).status, 200);
    const second = await expectFrame(b.dl, FRAME_OFFER);
    assert.equal((await b.app.sendFrames([frame(FRAME_ACCEPT, second.conn, ticketB)])).status, 200);
    assert.equal((await expectFrame(a.dl, FRAME_CONNECTED)).conn, 5);
  });
});

test('an open pair whose handshake never happens is dropped; one that carried a byte is kept', async () => {
  await withRelay({ pendingMs: 300 }, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    // Open, and then nothing is said on it: after the wait both are told.
    const first = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 5);
    const closedA = await expectFrame(a.dl, FRAME_CLOSE, 3000);
    assert.equal(closedA.conn, first.a);
    assert.deepEqual([...closedA.payload], [0]);
    const closedB = await expectFrame(b.dl, FRAME_CLOSE, 3000);
    assert.equal(closedB.conn, first.b);
    assert.equal(ctx.relay.counters.stalePairs, 1);
    // Again, with one byte carried: it stays, however long the silence after.
    const second = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 6);
    assert.equal((await a.app.sendFrames([frame(FRAME_DATA, second.a, Buffer.from([1]))])).status, 200);
    assert.deepEqual([...(await expectFrame(b.dl, FRAME_DATA)).payload], [1]);
    await sleep(700);
    await expectNoFrame(a.dl, 100);
    await expectNoFrame(b.dl, 100);
    assert.equal(ctx.relay.counters.stalePairs, 1);
  });
});

test('Bye ends the session at once, and the computer connected to it is told reason 1', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 5);
    assert.equal((await a.app.sendFrames([frame(FRAME_BYE, 0)])).status, 200);
    const closed = await expectFrame(b.dl, FRAME_CLOSE);
    assert.equal(closed.conn, conns.b);
    assert.deepEqual([...closed.payload], [1]);
    await a.dl.closed;
    assert.equal(ctx.relay.counters.byes, 1);
    // Its session is gone: a send under that name is not known any more.
    const late = await a.app.sendFrames([frame(FRAME_PING, 0)]);
    assert.equal(late.status, 401);
    // A Bye is empty: one with a payload is a violation.
    const c = await bringOnline(ctx, makeTicketBytes({ publicKey: publicKeyFor(3) }));
    const odd = await c.app.sendFrames([frame(FRAME_BYE, 0, Buffer.from([1]))]);
    assert.equal(odd.status, 400);
    await c.dl.closed;
  });
});

test('a stopped reader holds four bodies, not any number the sender posts', async () => {
  await withRelay({ stallMs: 800 }, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 5);
    // B stops reading. The sockets' own buffers take a few megabytes
    // before the relay feels it, so bodies go out until one does not come
    // back: that one's Data frames are parked on B's backpressure (its
    // POST stays open — the answer comes after its frames are carried).
    b.dl.pause();
    const chunk = Buffer.alloc(MAX_DATA_PAYLOAD);
    const frames = [];
    for (let i = 0; i < 48; i += 1) frames.push(frame(FRAME_DATA, conns.a, chunk));
    let parked = null;
    for (let body = 0; body < 8 && !parked; body += 1) {
      const sent = a.app.sendSingleBody(frames);
      let done = false;
      sent.then(() => { done = true; }, () => { done = true; });
      await sleep(400);
      if (!done) parked = sent;
    }
    assert.ok(parked, 'a body parked on the stopped reader within a few bodies');
    // A place is held until a body's frames are DONE being carried —
    // released when the reading ended, every posted body took a place
    // while it waited for its turn, and the relay's memory grew with the
    // sender's patience. The parked body holds one: of five more, at
    // least one is refused.
    const small = [];
    for (let i = 0; i < 2; i += 1) small.push(frame(FRAME_DATA, conns.a, Buffer.alloc(1000)));
    const posts = [];
    for (let i = 0; i < 5; i += 1) posts.push(a.app.sendSingleBody([...small]));
    const answers = await Promise.all(posts);
    const statuses = answers.map((r) => r.status).sort().join(',');
    assert.match(statuses, /429/, `no body was refused: ${statuses}`);
    // B back online: the pair stalls out on its own rule, the parked
    // answer comes, the held places come back.
    b.dl.resume();
    await sleep(1500);
    assert.ok(ctx.relay.counters.stalledPairs >= 1);
    const settled = await Promise.race([parked, sleep(4000).then(() => 'still open')]);
    assert.notEqual(settled, 'still open', 'the parked body was answered');
  });
});

test('a seat that stops reading while a queueful waits is swept', async () => {
  await withRelay({ stallMs: 500, pendingMs: 400 }, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const ticketB = makeTicketBytes({ publicKey: publicKeyFor(2) });
    const a = await bringOnline(ctx, ticketA);
    const b = await bringOnline(ctx, ticketB);
    const conns = await connectPair(a.app, a.dl, ticketA, b.app, b.dl, ticketB, 5);
    b.dl.pause();
    const chunk = Buffer.alloc(MAX_DATA_PAYLOAD);
    const frames = [];
    for (let i = 0; i < 48; i += 1) frames.push(frame(FRAME_DATA, conns.a, chunk));
    let parked = false;
    for (let body = 0; body < 8 && !parked; body += 1) {
      const sent = a.app.sendSingleBody(frames);
      let done = false;
      sent.then(() => { done = true; }, () => { done = true; });
      await sleep(300);
      if (!done) parked = true;
    }
    assert.ok(parked, 'a queueful is waiting toward B');
    // The pair stalls on its own rule, and the seat itself goes too: a
    // queueful waiting and nothing of it leaving for stallMs is a computer
    // that stopped reading, whatever the frames are. Its session is gone.
    await sleep(2200);
    assert.ok(ctx.relay.counters.stalledSeats >= 1, `seats swept: ${ctx.relay.counters.stalledSeats}`);
    const late = await b.app.sendSingleBody([frame(FRAME_PING, 0)]);
    assert.equal(late.status, 401);
    b.dl.resume();
  });
});

test('calls past the window\u2019s limit are answered full', async () => {
  await withRelay({}, async (ctx) => {
    const ticketA = makeTicketBytes({ publicKey: publicKeyFor(1) });
    const a = await bringOnline(ctx, ticketA);
    const nobody = publicKeyFor(9);
    const calls = [];
    for (let i = 0; i < 61; i += 1) {
      calls.push(frame(FRAME_CALL, 100 + i, Buffer.concat([installId(nobody), ticketA])));
    }
    assert.equal((await a.app.sendSingleBody(calls)).status, 200);
    const reasons = [];
    for (let i = 0; i < 61; i += 1) reasons.push((await expectFrame(a.dl, FRAME_NOROUTE)).payload[0]);
    assert.deepEqual([...new Set(reasons.slice(0, 60))], [1]);
    assert.equal(reasons[60], 4);
    assert.equal(ctx.relay.counters.callTooMany, 1);
  });
});

test('fixture sanity', () => {
  assert.ok(Buffer.isBuffer(OTHER_ACCOUNT_BYTES) && OTHER_ACCOUNT_BYTES.length === 16);
  assert.notEqual(OTHER_ACCOUNT_BYTES.toString('hex'), VECTOR_ACCOUNT_HEX);
});
