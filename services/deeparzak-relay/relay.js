'use strict';

/*
 * deeparzak-relay — an authenticated byte relay for Deeparzak.
 *
 * Two desktop installations of the same Deeparzak account, each behind a home
 * router, connect OUT to this service over HTTPS (in production behind the
 * existing Caddy reverse proxy — see README.md for the deployment that is
 * deliberately NOT done here). Each app authenticates with a 144-byte
 * admission ticket signed by the account server, opens one held-open download
 * stream (GET /v1/dl) and pushes batches of frames (POST /v1/send). The relay
 * pairs connections between the two installations of one account and forwards
 * opaque frames it cannot read: the apps encrypt everything end to end.
 *
 * Held-to rules for this file:
 *   - Node built-in modules only, no packages, no build step, plain
 *     CommonJS, targeting the Node 20 standard library.
 *   - Correctness and predictable failure over speed: every protocol
 *     deviation has one deterministic, documented outcome (see README.md).
 *   - Nothing sensitive is ever logged: no tickets, no session ids, no
 *     install ids, no frame bytes — only event names, reasons and counts.
 *
 * Wire formats (all integers little-endian):
 *
 *   ticket (144 bytes):
 *     0   4   magic "DZT1"          24  32  Ed25519 public key (raw)
 *     4   1   keyId                 56   8  expiresUnixMs (u64)
 *     5   1   flags (must be 0)     64  16  nonce
 *     6   2   reserved (must be 0)  80  64  Ed25519 signature over [0..80)
 *     8  16   account: first 16 bytes of SHA-256(UTF-8 account id)
 *
 *   frame (7-byte header + payload):
 *     0  1  type      5  2  payload length (u16)
 *     1  4  conn (u32, 0 when not about a connection)
 *
 *   types: 1 Ping, 2 Pong, 3 Call, 4 Offer, 5 Accept, 6 Refuse,
 *          7 Connected, 8 Data, 9 Close, 10 NoRoute.
 */

const http = require('node:http');
const crypto = require('node:crypto');

// ---------------------------------------------------------------------------
// Protocol constants (shared with the account server route and the apps).

const TICKET_MAGIC = Buffer.from([0x44, 0x5a, 0x54, 0x31]); // "DZT1"
const TICKET_LEN = 144;
const TICKET_SIGNED_LEN = 80;
const TICKET_ACCOUNT_OFF = 8;
const TICKET_PUBLIC_KEY_OFF = 24;
const TICKET_EXPIRES_OFF = 56;
const TICKET_SIG_OFF = 80;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ACCOUNT_ID_LEN = 16;
const INSTALL_ID_LEN = 32; // SHA-256 of the installation's public key
const CALL_PAYLOAD_LEN = INSTALL_ID_LEN + TICKET_LEN; // 176
const ACCEPT_PAYLOAD_LEN = TICKET_LEN; // 144
const ONE_BYTE_PAYLOAD_LEN = 1;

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
const MAX_ANY_PAYLOAD = 65535;

// Close frame reason bytes.
const CLOSE_PEER_CLOSED = 0;
const CLOSE_PEER_LEFT = 1;
const CLOSE_SHUTDOWN = 2;
const CLOSE_STALLED = 3;

// NoRoute frame reason bytes.
const NOROUTE_OFFLINE = 1;
const NOROUTE_ACCOUNT = 2;
const NOROUTE_TICKET = 3;
const NOROUTE_FULL = 4;

// ---------------------------------------------------------------------------
// Limits and defaults (env-configurable ones are read in main()).

const PORT_DEFAULT = 38116;
const HOST_DEFAULT = '127.0.0.1';
const MAX_SESSIONS_DEFAULT = 1000;
const HELLO_BODY_LIMIT = 64 * 1024;
const SEND_BODY_LIMIT = 4 * 1024 * 1024;
const SEND_CONCURRENT_MAX = 4; // /v1/send bodies of one session read at once
const HELLO_RATE_LIMIT = 30;
const HELLO_RATE_WINDOW_MS = 60 * 1000;
const HELLO_RATE_MAX_IPS = 10000;
const HELLO_GRACE_MS = 60 * 1000; // hello without a download stream -> dropped
// Open + pending pairs per session. Each computer of an account has at
// most two with another (one it called for, one the other did), so this
// leaves room for an account of some thirty computers.
const MAX_PAIRS_PER_SESSION_DEFAULT = 64;
// Toward one computer at most this much waits in the relay (not yet taken by
// the sockets): further frames wait for its stream to drain. A stream that
// has this much waiting and has taken nothing for STALL_MS is a computer
// that stopped: the pair is closed.
const QUEUE_SOFT = 1024 * 1024;
const STALL_MS_DEFAULT = 30 * 1000;
// A pair that is still pending (no Accept or Refuse came), or open and
// has carried nothing (a handshake that never happened), is dropped after
// this long: left alone, a pending pair counts toward the limit for good.
const PENDING_MAX_MS = 60 * 1000;
const SWEEP_MS = 5 * 1000;
// A Ping is answered at most this often per session. Answered one for one,
// a session posting nothing but Pings and reading its stream never grew
// the relay's memory without end.
const PONG_MIN_GAP_MS = 500;
// Calls one session may make in a window: a computer polling an offline
// one twice a second stays far below it.
const CALL_RATE_LIMIT = 60;
const CALL_RATE_WINDOW_MS = 10 * 1000;

// Standard base64 (with padding) only — the same encoding the account server
// hands out. Anything else is a malformed header, not an invalid ticket.
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const EMPTY_PAYLOAD = Buffer.alloc(0);

// ---------------------------------------------------------------------------
// Small shared helpers.

function noop() {}

function defaultLogger(event, fields) {
  // Event names, reasons and counts only — never ids or bytes.
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
}

function respondJson(res, status, body) {
  if (!res || res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

/**
 * The address a request came from. Behind the reverse proxy (the way this
 * service is meant to run: every connection is the proxy's, from this
 * machine) the proxy appends the address it saw to X-Forwarded-For, so the
 * last entry is that one — the entries before it are whatever the client
 * sent. A connection from anywhere else is named by its socket, whatever
 * headers it carries.
 */
function clientAddress(req) {
  const direct = req.socket.remoteAddress || 'unknown';
  const forwarded = req.headers['x-forwarded-for'];
  const local = direct === '::1' || direct === '::ffff:127.0.0.1' || /^127\./.test(direct);
  if (!forwarded || !local) return direct;
  const list = Array.isArray(forwarded) ? forwarded.join(',') : String(forwarded);
  const seen = list.split(',').pop().trim();
  return seen || direct;
}

/**
 * Read a request body up to `cap` bytes. Never rejects: resolves
 * { body, over:false } on a complete read, { body:null, over:true } when the
 * cap is exceeded (the rest of the body is discarded so the socket can carry
 * the error answer), or { body:null, over:false, aborted:true } when the
 * client went away mid-body.
 */
function readBody(req, cap) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > cap) {
        req.removeListener('data', onData);
        req.resume(); // discard the remainder; Node closes the connection
        finish({ body: null, over: true, aborted: false });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish({ body: Buffer.concat(chunks), over: false, aborted: false });
    const onError = () => finish({ body: null, over: false, aborted: true });
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onError);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
  });
}

/** Drain a bounded slice of the body, then answer (keeps keep-alive sane). */
function respondAfterDrain(req, res, cap, respond) {
  readBody(req, cap).then((r) => {
    if (!r.aborted) respond();
  });
}

function encodeFrame(type, conn, payload) {
  const buf = Buffer.allocUnsafe(FRAME_HEADER_LEN + payload.length);
  buf[0] = type;
  buf.writeUInt32LE(conn >>> 0, 1);
  buf.writeUInt16LE(payload.length, 5);
  payload.copy(buf, FRAME_HEADER_LEN);
  return buf;
}

/**
 * Verify a 144-byte admission ticket against the configured account-server
 * signing keys. Returns { ok:true, account, publicKey } or { ok:false,
 * reason } — the reason is a stable token used ONLY for logging.
 */
function verifyTicket(bytes, keyObjects, nowMs) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== TICKET_LEN) return { ok: false, reason: 'length' };
  if (!bytes.subarray(0, 4).equals(TICKET_MAGIC)) return { ok: false, reason: 'magic' };
  const keyObject = keyObjects.get(bytes[4]);
  if (!keyObject) return { ok: false, reason: 'key' };
  if (bytes[5] !== 0) return { ok: false, reason: 'flags' };
  if (bytes[6] !== 0 || bytes[7] !== 0) return { ok: false, reason: 'reserved' };
  const expires = bytes.readBigUInt64LE(TICKET_EXPIRES_OFF);
  if (expires <= BigInt(nowMs)) return { ok: false, reason: 'expired' };
  const signatureOk = crypto.verify(
    null,
    bytes.subarray(0, TICKET_SIGNED_LEN),
    keyObject,
    bytes.subarray(TICKET_SIG_OFF),
  );
  if (!signatureOk) return { ok: false, reason: 'signature' };
  return {
    ok: true,
    account: bytes.subarray(TICKET_ACCOUNT_OFF, TICKET_ACCOUNT_OFF + ACCOUNT_ID_LEN),
    publicKey: bytes.subarray(TICKET_PUBLIC_KEY_OFF, TICKET_PUBLIC_KEY_OFF + 32),
  };
}

/**
 * Normalize configured signing keys: Map or plain object of keyId -> raw
 * 32-byte Ed25519 public key (Buffer or base64 string), into a Map of keyId
 * -> SPKI-wrapped KeyObject ready for crypto.verify(). Throws with a clear
 * message on anything malformed.
 */
function normalizePublicKeys(input) {
  const entries = input instanceof Map ? input.entries() : Object.entries(input || {});
  const keyObjects = new Map();
  for (const [rawId, rawKey] of entries) {
    const id = typeof rawId === 'number' ? rawId : Number(rawId);
    if (!Number.isInteger(id) || id < 0 || id > 255) {
      throw new Error(`ticket public key id "${rawId}" is not an integer in [0, 255]`);
    }
    let key = rawKey;
    if (typeof key === 'string') key = Buffer.from(key, 'base64');
    if (!Buffer.isBuffer(key) || key.length !== 32) {
      throw new Error(`ticket public key for id ${id} must be exactly 32 raw Ed25519 bytes`);
    }
    // A "key" of zero bytes is no key: against one a signature of zeros
    // passes the check for any message (measured with the curve's
    // cofactored check). The process refuses to start with it.
    if (key.every((byte) => byte === 0)) {
      throw new Error(`ticket public key for id ${id} is all zeros, which verifies anything`);
    }
    const der = Buffer.concat([ED25519_SPKI_PREFIX, key]);
    keyObjects.set(id, crypto.createPublicKey({ key: der, format: 'der', type: 'spki' }));
  }
  if (keyObjects.size === 0) {
    throw new Error('at least one ticket public key must be configured');
  }
  return keyObjects;
}

// ---------------------------------------------------------------------------
// The relay factory.

/**
 * createRelay({ publicKeys, maxSessions, now, log }) -> { server, close() }
 *
 *   publicKeys  Map/object of keyId -> raw 32-byte Ed25519 public key
 *               (Buffer or base64 string). Required, non-empty.
 *   maxSessions session table capacity (default 1000).
 *   maxPairsPerSession  open + pending connections one session may have
 *               (default 64; tests lower it).
 *   now         injectable clock, () => epoch ms (default Date.now).
 *   stallMs     how long a stream with QUEUE_SOFT waiting may take nothing
 *               before its pair is closed (default 30 s; tests shorten it).
 *   pendingMs   how long a pair may stay pending, or open with nothing
 *               carried, before it is dropped (default 60 s; tests shorten it).
 *   log         (event, fields) => void; pass null to silence (tests do).
 *
 * The server is returned unlistened; call server.listen() yourself or run
 * this file directly (main() reads env and listens).
 */
function createRelay(options) {
  const opts = options || {};
  const keyObjects = normalizePublicKeys(opts.publicKeys);
  const maxSessions = opts.maxSessions === undefined ? MAX_SESSIONS_DEFAULT : opts.maxSessions;
  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw new Error('maxSessions must be a positive integer');
  }
  const maxPairs = opts.maxPairsPerSession === undefined ? MAX_PAIRS_PER_SESSION_DEFAULT : opts.maxPairsPerSession;
  if (!Number.isInteger(maxPairs) || maxPairs < 1) {
    throw new Error('maxPairsPerSession must be a positive integer');
  }
  const now = opts.now === undefined ? Date.now : opts.now;
  if (typeof now !== 'function') throw new Error('now must be a function returning epoch ms');
  const stallMs = opts.stallMs === undefined ? STALL_MS_DEFAULT : opts.stallMs;
  if (!Number.isFinite(stallMs) || stallMs < 0) {
    throw new Error('stallMs must be a non-negative number of milliseconds');
  }
  const pendingMs = opts.pendingMs === undefined ? PENDING_MAX_MS : opts.pendingMs;
  if (!Number.isFinite(pendingMs) || pendingMs < 0) {
    throw new Error('pendingMs must be a non-negative number of milliseconds');
  }
  const log = opts.log === undefined ? defaultLogger : opts.log || noop;
  const counters = {
    helloOk: 0, helloReject: 0, helloRateLimited: 0, helloTooLarge: 0, sessionFull: 0,
    seatReplaced: 0, seatExpired: 0, dlOpen: 0, dlReplaced: 0, dlEnded: 0,
    pingIn: 0, pongOut: 0, pongIn: 0, framesIn: 0, ignoredFrames: 0,
    dataForwarded: 0, dataBytesForwarded: 0, callsRouted: 0, noRoutes: 0,
    pairsCreated: 0, pairsOpened: 0, pairDrops: 0, frameViolations: 0,
    stalledPairs: 0, sendTooLarge: 0, sendTooMany: 0, sendNoLength: 0, callBadTicket: 0,
    callOffline: 0, callAccountMismatch: 0, callFull: 0, callConnInUse: 0,
    acceptBadTicket: 0, stalePairs: 0, callTooMany: 0, byes: 0, stalledSeats: 0,
  };

  // Core tables. seatsByPublicKey is the seat table (one seat per install
  // public key); seatsByInstall indexes the same sessions by install id
  // (SHA-256 of the public key) for Call routing.
  const sessions = new Map(); // session id hex -> session
  const seatsByPublicKey = new Map(); // public key hex -> session
  const seatsByInstall = new Map(); // install id hex -> session
  const pairsAll = new Set();
  const helloTimers = new Set();
  const helloTimes = new Map(); // address -> recent hello timestamps (rate limit)

  // -------------------------------------------------------------------------
  // Rate limiting (per IP, sliding one-minute window).

  function recordHello(ip, nowMs) {
    let times = helloTimes.get(ip);
    if (!times) {
      times = [];
      helloTimes.set(ip, times);
    }
    const cutoff = nowMs - HELLO_RATE_WINDOW_MS;
    while (times.length > 0 && times[0] <= cutoff) times.shift();
    times.push(nowMs);
    if (helloTimes.size > HELLO_RATE_MAX_IPS) pruneHelloTimes(nowMs);
    return times.length;
  }

  function pruneHelloTimes(nowMs) {
    const cutoff = nowMs - HELLO_RATE_WINDOW_MS;
    for (const [ip, times] of helloTimes) {
      const alive = times.filter((t) => t > cutoff);
      if (alive.length === 0) helloTimes.delete(ip);
      else helloTimes.set(ip, alive);
    }
    while (helloTimes.size > HELLO_RATE_MAX_IPS) {
      // Still overflowing (a flood of distinct IPs): drop insertion-order
      // oldest entries. Counting is per-IP so any drop policy is safe.
      const oldest = helloTimes.keys().next().value;
      if (oldest === undefined) break;
      helloTimes.delete(oldest);
    }
  }

  // -------------------------------------------------------------------------
  // Waiting for a stream to drain.

  /** Resolves when `res` drained or closed, or `ms` passed — whichever first. */
  function drained(res, ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        res.off('drain', done);
        res.off('close', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      res.on('drain', done);
      res.on('close', done);
    });
  }

  // -------------------------------------------------------------------------
  // Sessions, seats and pairs.

  function createSession(ticketView) {
    const id = crypto.randomBytes(32).toString('hex');
    const publicKeyHex = ticketView.publicKey.toString('hex');
    const installId = crypto.createHash('sha256').update(ticketView.publicKey).digest();
    const installHex = installId.toString('hex');
    /** @type {object} */
    const session = {
      id,
      publicKeyHex,
      installId,
      installHex,
      accountHex: ticketView.account.toString('hex'),
      dl: null,
      taken: 0, // bytes toward this computer the sockets have taken
      dlProgressAt: 0, // when the download stream last carried something out
      helloTimer: null,
      lastPongAt: 0,
      callWindow: { at: 0, count: 0 },
      bye: false,
      pairs: new Set(),
      connIndex: new Map(), // conn id -> { pair, role }
      connAlloc: 0, // allocation hint for incoming conn ids
      chain: Promise.resolve(), // serializes /v1/send bodies in start order
      inflight: new Set(), // send requests whose bodies are being read
      dead: false,
    };
    sessions.set(id, session);
    seatsByPublicKey.set(publicKeyHex, session);
    seatsByInstall.set(installHex, session);
    // A seat that never claims its download stream is dropped.
    const helloTimer = setTimeout(() => {
      session.helloTimer = null;
      helloTimers.delete(helloTimer);
      if (!session.dead && !session.dl) {
        counters.seatExpired++;
        log('seat_expired');
        removeSession(session, 'hello_unclaimed');
      }
    }, HELLO_GRACE_MS);
    if (typeof helloTimer.unref === 'function') helloTimer.unref();
    session.helloTimer = helloTimer;
    helloTimers.add(helloTimer);
    return session;
  }

  function registerPair(pair) {
    pairsAll.add(pair);
    pair.caller.pairs.add(pair);
    pair.target.pairs.add(pair);
    pair.caller.connIndex.set(pair.callerConn, { pair, role: 'caller' });
    pair.target.connIndex.set(pair.targetConn, { pair, role: 'target' });
    counters.pairsCreated++;
  }

  function dropPair(pair) {
    if (pair.dead) return;
    pair.dead = true;
    pairsAll.delete(pair);
    pair.caller.pairs.delete(pair);
    pair.target.pairs.delete(pair);
    if (pair.caller.connIndex.get(pair.callerConn)?.pair === pair) {
      pair.caller.connIndex.delete(pair.callerConn);
    }
    if (pair.target.connIndex.get(pair.targetConn)?.pair === pair) {
      pair.target.connIndex.delete(pair.targetConn);
    }
    counters.pairDrops++;
  }

  /** Close reason 3: one side stopped taking its bytes. Both sides are told. */
  function dropPairStalled(pair) {
    writeFrameToSession(pair.caller, FRAME_CLOSE, pair.callerConn, Buffer.from([CLOSE_STALLED]));
    writeFrameToSession(pair.target, FRAME_CLOSE, pair.targetConn, Buffer.from([CLOSE_STALLED]));
    dropPair(pair);
  }

  /**
   * Pairs that should not still be here: one still pending (no Accept or
   * Refuse came in time) and one open that has carried nothing (a
   * handshake that never happened). Left alone, the first counts toward
   * the limit for good; both sides are told the connection did not hold.
   */
  function sweepPairs() {
    const at = now();
    // A seat whose stream has a queueful waiting while nothing of it has
    // left for stallMs — not Data, not the little frames of a poller — is
    // a computer that stopped reading: its seat goes, so nothing waits in
    // the relay for it for good. (A pair's own stall rule sees only Data;
    // this one sees the stream.)
    for (const session of sessions.values()) {
      if (session.dead || !session.dl) continue;
      const res = session.dl;
      if (res.writableEnded || res.destroyed) continue;
      if (
        res.writableLength >= QUEUE_SOFT &&
        at - session.dlProgressAt >= stallMs
      ) {
        counters.stalledSeats++;
        log('seat_stalled');
        removeSession(session, 'stalled');
      }
    }
    for (const pair of pairsAll) {
      if (pair.dead) continue;
      const tooLong =
        (pair.state === 'pending' && at - pair.since >= pendingMs) ||
        (pair.state === 'open' && pair.carried === 0 && at - pair.openedAt >= pendingMs);
      if (!tooLong) continue;
      counters.stalePairs++;
      log('pair_stale', { state: pair.state });
      const reason = Buffer.from([CLOSE_PEER_CLOSED]);
      writeFrameToSession(pair.caller, FRAME_CLOSE, pair.callerConn, reason);
      writeFrameToSession(pair.target, FRAME_CLOSE, pair.targetConn, reason);
      dropPair(pair);
    }
  }

  function retireSession(session, why) {
    if (session.dead) return;
    session.dead = true;
    if (session.helloTimer) {
      clearTimeout(session.helloTimer);
      helloTimers.delete(session.helloTimer);
      session.helloTimer = null;
    }
    if (sessions.get(session.id) === session) sessions.delete(session.id);
    if (seatsByPublicKey.get(session.publicKeyHex) === session) {
      seatsByPublicKey.delete(session.publicKeyHex);
    }
    if (seatsByInstall.get(session.installHex) === session) {
      seatsByInstall.delete(session.installHex);
    }
    const res = session.dl;
    session.dl = null;
    if (res && !res.writableEnded && !res.destroyed) res.end();
    session.inflight.clear();
    session.connIndex.clear();
    counters.dlEnded++;
    log('session_end', { why, pairs: session.pairs.size });
  }

  /** Session ended for any reason: peers get Close reason 1 on their own id. */
  function removeSession(session, why) {
    if (session.dead) return;
    for (const pair of [...session.pairs]) {
      const iAmCaller = pair.caller === session;
      const other = iAmCaller ? pair.target : pair.caller;
      const otherConn = iAmCaller ? pair.targetConn : pair.callerConn;
      if (!other.dead) {
        writeFrameToSession(other, FRAME_CLOSE, otherConn, Buffer.from([CLOSE_PEER_LEFT]));
      }
      dropPair(pair);
    }
    retireSession(session, why);
  }

  // -------------------------------------------------------------------------
  // Frame output and Data forwarding.

  /** Writes one frame to a session's stream; `taken` runs once the sockets have it. */
  function writeFrameToSession(session, type, conn, payload, taken) {
    const res = session.dl;
    if (!res || session.dead || res.writableEnded || res.destroyed) return false;
    // Every frame that leaves marks the moment: a stream whose frames stop
    // leaving while a queueful waits is a computer that stopped reading,
    // and the sweep below ends its seat (a pair's own stall rule sees only
    // Data frames; a poller's little NoRoutes would otherwise wait in it
    // for good).
    const progressed = (err) => {
      if (!err) session.dlProgressAt = now();
      if (taken) taken(err);
    };
    return res.write(encodeFrame(type, conn, payload), progressed);
  }

  /**
   * Forwards one Data frame toward the other side of `pair`. (Node's write()
   * says false to every full frame on a healthy stream too — its watermark
   * is 16 KiB — so how much is really waiting is `writableLength`, and it
   * goes down as the sockets take frames.) With QUEUE_SOFT or more toward
   * that computer not yet taken, the frame waits for the stream to drain;
   * if the sockets take nothing for `stallMs` meanwhile, the computer
   * stopped, and the pair is closed with reason 3. Returns once the frame
   * is written, or will never be.
   */
  async function forwardData(sender, pair, payload) {
    const toCaller = sender === pair.target;
    const receiver = toCaller ? pair.caller : pair.target;
    const recvConn = toCaller ? pair.callerConn : pair.targetConn;
    const peerRes = receiver.dl;
    if (!peerRes || receiver.dead || peerRes.writableEnded || peerRes.destroyed) {
      // The receiver's stream is going away; its removal path drops the pair.
      return;
    }
    let waited = 0;
    let taken = receiver.taken;
    while (peerRes.writableLength >= QUEUE_SOFT) {
      if (waited >= stallMs) {
        counters.stalledPairs++;
        log('peer_stalled');
        dropPairStalled(pair);
        return;
      }
      const step = Math.min(stallMs - waited, 1000);
      await drained(peerRes, step);
      if (pair.dead || receiver.dead || receiver.dl !== peerRes) return;
      if (peerRes.writableEnded || peerRes.destroyed) return;
      waited = receiver.taken > taken ? 0 : waited + step;
      taken = receiver.taken;
    }
    counters.dataForwarded++;
    counters.dataBytesForwarded += payload.length;
    pair.carried += payload.length;
    const frame = encodeFrame(FRAME_DATA, recvConn, payload);
    writeFrameToSession(receiver, FRAME_DATA, recvConn, payload, () => {
      receiver.taken += frame.length;
    });
  }

  function sendNoRoute(session, conn, reason) {
    counters.noRoutes++;
    writeFrameToSession(session, FRAME_NOROUTE, conn, Buffer.from([reason]));
  }

  // -------------------------------------------------------------------------
  // Frame handlers. Each returns true when the frame violates the protocol
  // (the session then ends); everything else is handled or counted+ignored.

  function handleCall(session, conn, payload) {
    if (session.connIndex.has(conn)) {
      // The caller reused one of its own conn ids; honoring it would corrupt
      // routing. Not an enumerated violation — ignore and count.
      counters.callConnInUse++;
      counters.ignoredFrames++;
      return;
    }
    const at = now();
    if (at - session.callWindow.at >= CALL_RATE_WINDOW_MS) {
      session.callWindow = { at, count: 0 };
    }
    session.callWindow.count++;
    if (session.callWindow.count > CALL_RATE_LIMIT) {
      // Said as "full", which a caller waits out.
      counters.callTooMany++;
      sendNoRoute(session, conn, NOROUTE_FULL);
      return;
    }
    const targetId = payload.subarray(0, INSTALL_ID_LEN);
    const ticketBytes = payload.subarray(INSTALL_ID_LEN);
    const targetHex = targetId.toString('hex');
    if (targetHex === session.installHex) {
      // One installation may not call itself.
      sendNoRoute(session, conn, NOROUTE_OFFLINE);
      return;
    }
    const v = verifyTicket(ticketBytes, keyObjects, at);
    if (!v.ok) {
      counters.callBadTicket++;
      sendNoRoute(session, conn, NOROUTE_TICKET);
      return;
    }
    const target = seatsByInstall.get(targetHex);
    if (!target || target.dead || !target.dl || target.dl.writableEnded) {
      counters.callOffline++;
      sendNoRoute(session, conn, NOROUTE_OFFLINE);
      return;
    }
    if (v.account.toString('hex') !== target.accountHex) {
      counters.callAccountMismatch++;
      sendNoRoute(session, conn, NOROUTE_ACCOUNT);
      return;
    }
    if (session.pairs.size >= maxPairs || target.pairs.size >= maxPairs) {
      counters.callFull++;
      sendNoRoute(session, conn, NOROUTE_FULL);
      return;
    }
    // Fresh non-zero incoming conn id, unused in the target's session — this
    // renumbering is what keeps an incoming id from colliding with the
    // target's own outgoing ids.
    let b;
    do {
      target.connAlloc = (target.connAlloc + 1) >>> 0;
      b = target.connAlloc;
    } while (b === 0 || target.connIndex.has(b));
    const pair = {
      caller: session,
      callerConn: conn,
      target,
      targetConn: b,
      state: 'pending',
      since: now(),
      openedAt: 0,
      carried: 0,
      dead: false,
    };
    registerPair(pair);
    writeFrameToSession(
      target,
      FRAME_OFFER,
      b,
      Buffer.concat([session.installId, ticketBytes]),
    );
    counters.callsRouted++;
  }

  function handleAccept(session, conn, payload) {
    const entry = session.connIndex.get(conn);
    if (!entry || entry.role !== 'target' || entry.pair.dead || entry.pair.state !== 'pending') {
      counters.ignoredFrames++;
      return;
    }
    const pair = entry.pair;
    const v = verifyTicket(payload, keyObjects, now());
    if (!v.ok) {
      // The target's ticket ran out. The pair cannot open, and is not kept
      // for a retry: a pending pair counts toward the limit, and nothing
      // ever came to retry. Both sides are told it did not hold.
      counters.acceptBadTicket++;
      log('accept_rejected', { reason: v.reason });
      const reason = Buffer.from([CLOSE_PEER_CLOSED]);
      writeFrameToSession(pair.caller, FRAME_CLOSE, pair.callerConn, reason);
      writeFrameToSession(pair.target, FRAME_CLOSE, pair.targetConn, reason);
      dropPair(pair);
      return;
    }
    pair.state = 'open';
    pair.openedAt = now();
    counters.pairsOpened++;
    writeFrameToSession(
      pair.caller,
      FRAME_CONNECTED,
      pair.callerConn,
      Buffer.concat([session.installId, payload]),
    );
    log('pair_open');
  }

  function handleRefuse(session, conn, payload) {
    const entry = session.connIndex.get(conn);
    if (!entry || entry.role !== 'target' || entry.pair.dead || entry.pair.state !== 'pending') {
      counters.ignoredFrames++;
      return;
    }
    const pair = entry.pair;
    writeFrameToSession(pair.caller, FRAME_REFUSE, pair.callerConn, payload);
    dropPair(pair);
  }

  function handleCloseFromApp(session, conn, payload) {
    const entry = session.connIndex.get(conn);
    if (!entry || entry.pair.dead) {
      counters.ignoredFrames++;
      return;
    }
    const pair = entry.pair;
    const iAmCaller = session === pair.caller;
    const other = iAmCaller ? pair.target : pair.caller;
    const otherConn = iAmCaller ? pair.targetConn : pair.callerConn;
    writeFrameToSession(other, FRAME_CLOSE, otherConn, payload); // same reason byte
    dropPair(pair);
  }

  function handleFrame(session, type, conn, payload) {
    const at = now();
    switch (type) {
      case FRAME_PING:
        if (payload.length !== 0) return true;
        counters.pingIn++;
        // A Ping is answered by a Pong on the pinger's own download stream —
        // at most so often, and never while that stream is backed up: a
        // computer that is not reading it is not waiting for one.
        if (
          session.dl &&
          session.dl.writableLength < QUEUE_SOFT &&
          at - session.lastPongAt >= PONG_MIN_GAP_MS
        ) {
          session.lastPongAt = at;
          if (writeFrameToSession(session, FRAME_PONG, conn, EMPTY_PAYLOAD)) counters.pongOut++;
        }
        return false;
      case FRAME_PONG:
        // A Pong is never answered.
        if (payload.length !== 0) return true;
        counters.pongIn++;
        return false;
      case FRAME_CALL: {
        if (payload.length !== CALL_PAYLOAD_LEN) return true;
        if (conn === 0) return true; // a Call's conn must be non-zero
        handleCall(session, conn, payload);
        return false;
      }
      case FRAME_ACCEPT:
        if (payload.length !== ACCEPT_PAYLOAD_LEN) return true;
        handleAccept(session, conn, payload);
        return false;
      case FRAME_REFUSE:
        if (payload.length !== ONE_BYTE_PAYLOAD_LEN) return true;
        handleRefuse(session, conn, payload);
        return false;
      case FRAME_CLOSE:
        if (payload.length !== ONE_BYTE_PAYLOAD_LEN) return true;
        handleCloseFromApp(session, conn, payload);
        return false;
      case FRAME_BYE:
        // The computer signed out, or is leaving: its session ends now,
        // and the computers connected to it are told (reason 1).
        if (payload.length !== 0) return true;
        counters.byes++;
        session.bye = true;
        removeSession(session, 'bye');
        return false;
      default:
        // Unknown type — and Offer/Connected/NoRoute, which are strictly
        // relay-to-app and forbidden from apps. (Data is handled by
        // processFrames, which may have to wait for the other side.)
        return true;
    }
  }

  /**
   * Parse and dispatch a whole /v1/send body in order; Data frames wait
   * when the computer they go to has enough waiting already. Resolves true
   * when a protocol violation was hit (frames before it were already
   * processed). Stops early, resolving false, if the session ends while it
   * waits: what is left is moot.
   */
  async function processFrames(session, body) {
    let off = 0;
    while (off < body.length) {
      if (body.length - off < FRAME_HEADER_LEN) return true; // trailing partial header
      const type = body[off];
      const conn = body.readUInt32LE(off + 1);
      const len = body.readUInt16LE(off + 5);
      if (off + FRAME_HEADER_LEN + len > body.length) return true; // beyond remaining
      const payload = body.subarray(off + FRAME_HEADER_LEN, off + FRAME_HEADER_LEN + len);
      off += FRAME_HEADER_LEN + len;
      if (len > MAX_ANY_PAYLOAD) return true; // unreachable via u16; explicit invariant
      if (type === FRAME_DATA && payload.length > MAX_DATA_PAYLOAD) return true;
      if (session.dead) return false;
      counters.framesIn++;
      if (type !== FRAME_DATA) {
        if (handleFrame(session, type, conn, payload)) return true;
        continue;
      }
      const entry = session.connIndex.get(conn);
      if (!entry || entry.pair.dead || entry.pair.state !== 'open') {
        // Unknown conn, dropped pair, or Data racing a not-yet-open pair.
        counters.ignoredFrames++;
        continue;
      }
      await forwardData(session, entry.pair, payload);
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // HTTP routes.

  function handleHello(req, res) {
    const ip = clientAddress(req);
    const at = now();
    if (recordHello(ip, at) > HELLO_RATE_LIMIT) {
      counters.helloRateLimited++;
      log('hello_rate_limited');
      return respondAfterDrain(req, res, HELLO_BODY_LIMIT, () =>
        respondJson(res, 429, { error: 'rate_limited' }),
      );
    }
    readBody(req, HELLO_BODY_LIMIT).then((r) => {
      if (r.aborted) return;
      if (r.over) {
        counters.helloTooLarge++;
        log('hello_reject', { reason: 'body_limit' });
        return respondJson(res, 413, { error: 'too_large' });
      }
      if (r.body.length > 0) {
        log('hello_reject', { reason: 'body' });
        return respondJson(res, 400, { error: 'body' });
      }
      const header = req.headers['x-deeparzak-ticket'];
      if (typeof header !== 'string' || !STRICT_BASE64_RE.test(header)) {
        log('hello_reject', { reason: 'header' });
        return respondJson(res, 400, { error: 'header' });
      }
      const bytes = Buffer.from(header, 'base64');
      if (bytes.length !== TICKET_LEN) {
        counters.helloReject++;
        log('hello_reject', { reason: 'length' });
        return respondJson(res, 401, { error: 'ticket' });
      }
      const v = verifyTicket(bytes, keyObjects, now());
      if (!v.ok) {
        counters.helloReject++;
        log('hello_reject', { reason: v.reason });
        return respondJson(res, 401, { error: 'ticket' });
      }
      // One seat per public key: a new hello replaces the old seat (its
      // streams are closed and its peers told), and freeing the seat first
      // means replacement never trips the table-full check.
      const publicKeyHex = v.publicKey.toString('hex');
      const existing = seatsByPublicKey.get(publicKeyHex);
      if (existing && !existing.dead) {
        counters.seatReplaced++;
        removeSession(existing, 'replaced');
      }
      if (sessions.size >= maxSessions) {
        counters.sessionFull++;
        log('session_full');
        return respondJson(res, 503, { error: 'full' });
      }
      const session = createSession(v);
      counters.helloOk++;
      log('hello_ok');
      respondJson(res, 200, { session: session.id });
    });
  }

  function attachDl(session, res) {
    const old = session.dl;
    session.dl = res;
    session.dlProgressAt = now();
    if (session.helloTimer) {
      clearTimeout(session.helloTimer);
      helloTimers.delete(session.helloTimer);
      session.helloTimer = null;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    // A held-open stream may stay empty for a while; flush the head now so
    // the app learns it is online (and tests can await the 200).
    res.flushHeaders();
    if (res.socket && typeof res.socket.setNoDelay === 'function') res.socket.setNoDelay(true);
    res.on('close', () => {
      if (session.dead || session.dl !== res) return; // replaced or already retired
      session.dl = null;
      removeSession(session, 'dl_ended');
    });
    res.on('error', noop);
    // A second download stream replaces the first; ending the old one here is
    // safe because its close handler no longer matches session.dl.
    if (old && old !== res && !old.writableEnded) {
      counters.dlReplaced++;
      old.end();
    }
    counters.dlOpen++;
    log('dl_open');
  }

  function handleDl(req, res) {
    const sid = req.headers['x-deeparzak-session'];
    const session = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (!session || session.dead) {
      return respondAfterDrain(req, res, HELLO_BODY_LIMIT, () =>
        respondJson(res, 401, { error: 'session' }),
      );
    }
    attachDl(session, res); // GET: no body to drain
  }

  function handleSendRoute(req, res) {
    const sid = req.headers['x-deeparzak-session'];
    const session = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (!session || session.dead) {
      return respondAfterDrain(req, res, HELLO_BODY_LIMIT, () =>
        respondJson(res, 401, { error: 'session' }),
      );
    }
    const clRaw = req.headers['content-length'];
    if (typeof clRaw !== 'string' || !/^\d+$/.test(clRaw)) {
      counters.sendNoLength++;
      return respondAfterDrain(req, res, HELLO_BODY_LIMIT, () =>
        respondJson(res, 400, { error: 'length_required' }),
      );
    }
    if (Number(clRaw) > SEND_BODY_LIMIT) {
      counters.sendTooLarge++;
      return respondAfterDrain(req, res, HELLO_BODY_LIMIT, () =>
        respondJson(res, 413, { error: 'too_large' }),
      );
    }
    // Enqueue BEFORE the body is read so bodies of one session are handled
    // strictly one at a time, in the order the requests started — even when a
    // client overlaps requests. The next body's handler runs only after this
    // one's frames are written (or the session died). A place is held from
    // before the read until the body's frames are DONE: released when the
    // reading ends, a body left its place while it still waited for its
    // turn, and a sender whose receiver trickled grew the relay's memory
    // without end — four held bodies are four held bodies, no more.
    if (session.inflight.size >= SEND_CONCURRENT_MAX) {
      counters.sendTooMany++;
      log('send_too_many');
      return respondAfterDrain(req, res, HELLO_BODY_LIMIT, () =>
        respondJson(res, 429, { error: 'busy' }),
      );
    }
    session.inflight.add(req);
    const bodyPromise = readBody(req, SEND_BODY_LIMIT);
    const run = session.chain.then(() => bodyPromise);
    session.chain = run.then(noop, noop);
    // The place is given back only when this body's frames are done being
    // carried (or the carrying failed): released any sooner, a body that
    // was read left its place while it still waited on a slow receiver,
    // and a sender could park any number of them in the relay.
    const settled = () => session.inflight.delete(req);
    run
      .then((r) => {
        if (r.aborted) return; // sender vanished mid-body
        if (r.over) {
          counters.sendTooLarge++;
          return respondJson(res, 413, { error: 'too_large' });
        }
        if (session.dead) return respondJson(res, 200, {}); // frames moot; dl is gone
        return processFrames(session, r.body).then((violation) => {
          if (session.dead) {
            // Ended while its frames were handled: its answer went with it —
            // except a Bye, which is answered, so the leaving computer's
            // request does not wait for nothing.
            if (session.bye) respondJson(res, 200, {});
            return;
          }
          if (violation) {
            counters.frameViolations++;
            log('send_violation');
            respondJson(res, 400, { error: 'frame' });
            removeSession(session, 'frame_violation');
          } else {
            respondJson(res, 200, {});
          }
        });
      })
      .catch((err) => {
        log('internal_error', { message: err && err.message ? 'handler' : 'unknown' });
        respondJson(res, 500, { error: 'internal' });
      })
      .then(settled, settled);
  }

  const server = http.createServer((req, res) => {
    let pathname = null;
    try {
      pathname = new URL(req.url, 'http://deeparzak.invalid').pathname;
    } catch {
      pathname = null;
    }
    req.on('error', noop);
    res.on('error', noop);
    if (pathname === '/v1/hello' && req.method === 'POST') return handleHello(req, res);
    if (pathname === '/v1/dl' && req.method === 'GET') return handleDl(req, res);
    if (pathname === '/v1/send' && req.method === 'POST') return handleSendRoute(req, res);
    const known = pathname === '/v1/hello' || pathname === '/v1/dl' || pathname === '/v1/send';
    const status = known ? 405 : 404;
    return respondAfterDrain(req, res, HELLO_BODY_LIMIT, () =>
      respondJson(res, status, { error: known ? 'method' : 'not_found' }),
    );
  });

  server.on('clientError', (err, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  const sweepTimer = setInterval(sweepPairs, Math.min(SWEEP_MS, Math.max(50, pendingMs / 4)));
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

  let closePromise = null;

  function close() {
    if (closePromise) return closePromise;
    closePromise = new Promise((resolveClose) => {
      // 1. Tell BOTH sides of every live pair that the relay is shutting
      //    down, then drop all pairs.
      for (const pair of [...pairsAll]) {
        if (pair.dead) continue;
        writeFrameToSession(pair.caller, FRAME_CLOSE, pair.callerConn, Buffer.from([CLOSE_SHUTDOWN]));
        writeFrameToSession(pair.target, FRAME_CLOSE, pair.targetConn, Buffer.from([CLOSE_SHUTDOWN]));
        dropPair(pair);
      }
      // 2. Retire every session without further peer notifications. This ends
      //    each held-open dl stream after the queued Close frames.
      const openDl = [];
      for (const session of [...sessions.values()]) {
        if (session.dl) openDl.push(session.dl);
        retireSession(session, 'shutdown');
      }
      clearInterval(sweepTimer);
      for (const timer of helloTimers) clearTimeout(timer);
      helloTimers.clear();
      helloTimes.clear();
      const stop = () => {
        server.close(() => resolveClose());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      };
      if (!server.listening) return stop();
      // 3. Give the reason-2 Close frames a real chance to flush before the
      //    remaining sockets are force-closed: wait for every dl stream to
      //    finish, capped so a wedged client cannot stall shutdown.
      const flushed = Promise.all(
        openDl.map((res) =>
          new Promise((done) => {
            if (res.writableEnded || res.destroyed) done();
            else res.on('close', done);
          }),
        ),
      );
      const cap = new Promise((done) => setTimeout(done, 250));
      Promise.race([flushed, cap]).then(stop);
    });
    return closePromise;
  }

  return { server, close, counters };
}

// ---------------------------------------------------------------------------
// Entrypoint: environment configuration and lifecycle.

function parsePublicKeysEnv(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(
      'RELAY_TICKET_PUBLIC_KEYS is required: comma-separated <keyId>:<base64 of the raw ' +
        '32-byte Ed25519 account-server signing key, e.g. 1:MCowBQ==',
    );
  }
  const map = new Map();
  for (const part of raw.split(',')) {
    const sep = part.indexOf(':');
    if (sep <= 0) {
      throw new Error(
        `RELAY_TICKET_PUBLIC_KEYS entry "${part}" is malformed; expected <keyId>:<base64>`,
      );
    }
    const idStr = part.slice(0, sep).trim();
    const keyStr = part.slice(sep + 1).trim();
    if (!/^\d+$/.test(idStr)) {
      throw new Error(`RELAY_TICKET_PUBLIC_KEYS keyId "${idStr}" is not a non-negative integer`);
    }
    const id = Number(idStr);
    if (id > 255) throw new Error(`RELAY_TICKET_PUBLIC_KEYS keyId ${id} is out of the u8 range`);
    const key = Buffer.from(keyStr, 'base64');
    if (key.length !== 32) {
      throw new Error(
        `RELAY_TICKET_PUBLIC_KEYS entry ${idStr} does not decode to exactly 32 raw bytes`,
      );
    }
    map.set(id, key);
  }
  if (map.size === 0) throw new Error('RELAY_TICKET_PUBLIC_KEYS contains no keys');
  return map;
}

function parsePortEnv(raw) {
  if (raw === undefined || raw === '') return PORT_DEFAULT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    throw new Error(`PORT "${raw}" is not an integer in [1, 65535]`);
  }
  return Number(raw);
}

function parseMaxSessionsEnv(raw) {
  if (raw === undefined || raw === '') return MAX_SESSIONS_DEFAULT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new Error(`MAX_SESSIONS "${raw}" is not a positive integer`);
  }
  return Number(raw);
}

function main() {
  let publicKeys;
  let port;
  let host;
  let maxSessions;
  try {
    publicKeys = parsePublicKeysEnv(process.env.RELAY_TICKET_PUBLIC_KEYS);
    port = parsePortEnv(process.env.PORT);
    host = process.env.HOST === undefined || process.env.HOST === '' ? HOST_DEFAULT : process.env.HOST;
    maxSessions = parseMaxSessionsEnv(process.env.MAX_SESSIONS);
  } catch (err) {
    console.error('deeparzak-relay: ' + err.message);
    process.exitCode = 1;
    return;
  }
  const relay = createRelay({ publicKeys, maxSessions });
  relay.server.on('error', (err) => {
    console.error('deeparzak-relay: ' + err.message);
    process.exitCode = 1;
  });
  relay.server.listen(port, host, () => {
    const addr = relay.server.address();
    const shown = typeof addr === 'object' && addr ? `${addr.address}:${addr.port}` : String(addr);
    console.log(JSON.stringify({ t: new Date().toISOString(), event: 'listening', addr: shown }));
  });
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ t: new Date().toISOString(), event: 'shutdown', signal }));
    relay.close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) main();

module.exports = { createRelay };
