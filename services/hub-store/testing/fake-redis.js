'use strict';

/*
 * A stand-in for Redis, for tests only.
 *
 * It speaks enough of the Redis wire format for the commands
 * services/hub-store/server.js passes, keeps the data in memory, and can be
 * told to fail the ways a real one does: lose its connections, go silent,
 * write its answers one byte at a time, send nonsense.
 *
 * It is written on purpose without the reader and the encoder of server.js:
 * a double built on the code under test would agree with whatever that code
 * gets wrong. The real check is on the machine the service runs on: the same
 * test file, given HUB_STORE_TEST_REDIS_URL, runs against the real Redis.
 */

const net = require('node:net');

const CRLF = '\r\n';
const CRLF_BYTES = Buffer.from(CRLF, 'latin1');

const reply = {
  simple: (text) => `+${text}${CRLF}`,
  error: (text) => `-${text}${CRLF}`,
  int: (n) => `:${n}${CRLF}`,
  bulk: (text) => (text === null ? `$-1${CRLF}` : `$${Buffer.byteLength(text, 'utf8')}${CRLF}${text}${CRLF}`),
  array: (parts) => (parts === null ? `*-1${CRLF}` : `*${parts.length}${CRLF}${parts.join('')}`),
};

const WRONGTYPE = 'WRONGTYPE Operation against a key holding the wrong kind of value';
const NOT_INT = 'ERR value is not an integer or out of range';

function isInteger(text) {
  return /^-?\d{1,15}$/.test(text);
}

/** Reads whole commands (arrays of bulk strings) out of what a client sends. */
class CommandReader {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
  }

  /** The next command as an array of strings, or null when it is not whole yet. */
  next() {
    const buf = this.buf;
    let at = 0;
    const line = () => {
      const eol = buf.indexOf(CRLF_BYTES, at);
      if (eol === -1) return null;
      const text = buf.toString('latin1', at, eol);
      at = eol + 2;
      return text;
    };
    const head = line();
    if (head === null) return null;
    if (!head.startsWith('*')) throw new Error('only arrays of bulk strings are spoken here');
    const count = Number(head.slice(1));
    const args = [];
    for (let i = 0; i < count; i += 1) {
      const part = line();
      if (part === null) return null;
      if (!part.startsWith('$')) throw new Error('only bulk strings are spoken here');
      const length = Number(part.slice(1));
      if (buf.length < at + length + 2) return null;
      if (buf[at + length] !== 13 || buf[at + length + 1] !== 10) throw new Error('unterminated argument');
      // Each argument is decoded on its own: a character can be split across two reads.
      args.push(buf.toString('utf8', at, at + length));
      at += length + 2;
    }
    this.buf = buf.subarray(at);
    return args;
  }
}

function bounds(list, startText, stopText) {
  const len = list.length;
  let start = Number(startText);
  let stop = Number(stopText);
  if (start < 0) start = Math.max(len + start, 0);
  if (stop < 0) stop = len + stop;
  if (start > stop || start >= len) return null;
  return [start, Math.min(stop, len - 1)];
}

function scoreBound(text) {
  if (text === '-inf') return -Infinity;
  if (text === '+inf' || text === 'inf') return Infinity;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/**
 * `createFakeRedis({ password, now })` returns the server once it listens:
 *   url(db)           a redis:// address for this fake
 *   close()           stop it
 *   keys              the data: Map name → { kind, value, expireAt }
 *   calls             every command received, as arrays of strings
 *   advance(ms)       move the fake's clock forward
 *   dropConnections() lose every client connection
 *   setSilent(on)     accept commands, answer nothing
 *   setByteByByte(on) write answers one byte at a time
 *   sendRaw(text)     write bytes of this test's choosing to every client
 */
function createFakeRedis({ password = null, now = Date.now } = {}) {
  const keys = new Map();
  const calls = [];
  const sockets = new Set();
  let extra = 0;
  let silent = false;
  let byteByByte = false;
  const clock = () => now() + extra;

  const live = (key) => {
    const entry = keys.get(key);
    if (entry === undefined) return null;
    if (entry.expireAt !== null && entry.expireAt <= clock()) {
      keys.delete(key);
      return null;
    }
    return entry;
  };

  const run = (args) => {
    const [cmd, ...rest] = args;
    switch (cmd) {
      case 'ping':
        return reply.simple('PONG');
      case 'auth':
        if (password === null) return reply.error('ERR Client sent AUTH, but no password is set');
        return rest[0] === password ? reply.simple('OK') : reply.error('WRONGPASS invalid username-password pair or user is disabled.');
      case 'select':
        return reply.simple('OK');
      case 'get': {
        const entry = live(rest[0]);
        if (entry === null) return reply.bulk(null);
        if (entry.kind !== 'string') return reply.error(WRONGTYPE);
        return reply.bulk(entry.value);
      }
      case 'set': {
        const key = rest[0];
        const value = rest[1];
        let ex = null;
        let nx = false;
        let xx = false;
        for (let i = 2; i < rest.length; i += 1) {
          const opt = rest[i].toUpperCase();
          if (opt === 'EX' || opt === 'PX') {
            const n = rest[i + 1];
            if (n === undefined || !isInteger(n)) return reply.error(NOT_INT);
            ex = Number(n) * (opt === 'EX' ? 1000 : 1);
            i += 1;
          } else if (opt === 'NX') nx = true;
          else if (opt === 'XX') xx = true;
          else return reply.error('ERR syntax error');
        }
        const exists = live(key) !== null;
        if ((nx && exists) || (xx && !exists)) return reply.bulk(null);
        keys.set(key, { kind: 'string', value, expireAt: ex === null ? null : clock() + ex });
        return reply.simple('OK');
      }
      case 'del': {
        return reply.int(live(rest[0]) !== null && keys.delete(rest[0]) ? 1 : 0);
      }
      case 'expire': {
        const entry = live(rest[0]);
        if (entry === null) return reply.int(0);
        if (!isInteger(rest[1])) return reply.error(NOT_INT);
        entry.expireAt = clock() + Number(rest[1]) * 1000;
        return reply.int(1);
      }
      case 'rpush': {
        const key = rest[0];
        let entry = live(key);
        if (entry === null) {
          entry = { kind: 'list', value: [], expireAt: null };
          keys.set(key, entry);
        } else if (entry.kind !== 'list') return reply.error(WRONGTYPE);
        entry.value.push(...rest.slice(1));
        return reply.int(entry.value.length);
      }
      case 'lrange': {
        const entry = live(rest[0]);
        if (entry === null) return reply.array([]);
        if (entry.kind !== 'list') return reply.error(WRONGTYPE);
        const range = bounds(entry.value, rest[1], rest[2]);
        if (range === null) return reply.array([]);
        return reply.array(entry.value.slice(range[0], range[1] + 1).map(reply.bulk));
      }
      case 'ltrim': {
        const entry = live(rest[0]);
        if (entry === null) return reply.simple('OK');
        if (entry.kind !== 'list') return reply.error(WRONGTYPE);
        const range = bounds(entry.value, rest[1], rest[2]);
        if (range === null) keys.delete(rest[0]);
        else entry.value = entry.value.slice(range[0], range[1] + 1);
        return reply.simple('OK');
      }
      case 'lpop': {
        const entry = live(rest[0]);
        if (entry === null) return rest.length === 2 ? reply.array(null) : reply.bulk(null);
        if (entry.kind !== 'list') return reply.error(WRONGTYPE);
        if (rest.length === 2) {
          if (!isInteger(rest[1])) return reply.error(NOT_INT);
          const taken = entry.value.splice(0, Math.max(Number(rest[1]), 0));
          if (entry.value.length === 0) keys.delete(rest[0]);
          return taken.length === 0 ? reply.array(null) : reply.array(taken.map(reply.bulk));
        }
        const taken = entry.value.shift();
        if (entry.value.length === 0) keys.delete(rest[0]);
        return reply.bulk(taken);
      }
      case 'zadd': {
        const key = rest[0];
        let entry = live(key);
        if (entry === null) {
          entry = { kind: 'zset', value: new Map(), expireAt: null };
          keys.set(key, entry);
        } else if (entry.kind !== 'zset') return reply.error(WRONGTYPE);
        const members = rest.slice(1);
        if (members.length === 0 || members.length % 2 !== 0) return reply.error('ERR wrong number of arguments for ‘zadd’ command');
        let added = 0;
        for (let i = 0; i < members.length; i += 2) {
          const score = scoreBound(members[i]);
          if (score === null) return reply.error(NOT_INT);
          if (!entry.value.has(members[i + 1])) added += 1;
          entry.value.set(members[i + 1], score);
        }
        return reply.int(added);
      }
      case 'zrem': {
        const entry = live(rest[0]);
        if (entry === null) return reply.int(0);
        if (entry.kind !== 'zset') return reply.error(WRONGTYPE);
        return reply.int(entry.value.delete(rest[1]) ? 1 : 0);
      }
      case 'zremrangebyscore': {
        const entry = live(rest[0]);
        if (entry === null) return reply.int(0);
        if (entry.kind !== 'zset') return reply.error(WRONGTYPE);
        const min = scoreBound(rest[1]);
        const max = scoreBound(rest[2]);
        if (min === null || max === null) return reply.error(NOT_INT);
        let removed = 0;
        for (const [member, score] of entry.value) {
          if (score >= min && score <= max) {
            entry.value.delete(member);
            removed += 1;
          }
        }
        if (entry.value.size === 0) keys.delete(rest[0]);
        return reply.int(removed);
      }
      case 'zcard': {
        const entry = live(rest[0]);
        if (entry === null) return reply.int(0);
        if (entry.kind !== 'zset') return reply.error(WRONGTYPE);
        return reply.int(entry.value.size);
      }
      default:
        return reply.error(`ERR unknown command \`${cmd}\``);
    }
  };

  const arity = (args) => {
    const [cmd, ...rest] = args;
    const table = { get: 1, del: 1, expire: 2, lrange: 3, ltrim: 3, zrem: 2, zremrangebyscore: 3, zcard: 1, exec: 0, discard: 0, multi: 0 };
    if (table[cmd] === undefined) return true;
    return rest.length === table[cmd];
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    const reader = new CommandReader();
    let signedIn = password === null;
    let queued = null;
    const write = (text) => {
      if (silent) return;
      if (!byteByByte) {
        socket.write(text, 'utf8');
        return;
      }
      const bytes = Buffer.from(text, 'utf8');
      for (let i = 0; i < bytes.length; i += 1) socket.write(bytes.subarray(i, i + 1));
    };
    socket.on('data', (chunk) => {
      reader.push(chunk);
      try {
        for (;;) {
          const args = reader.next();
          if (args === null) break;
          calls.push(args);
          const [cmd] = args;
          if (!signedIn) {
            if (cmd !== 'auth') {
              write(reply.error('NOAUTH Authentication required.'));
              continue;
            }
            const auth = run(args);
            if (auth === reply.simple('OK')) signedIn = true;
            write(auth);
            continue;
          }
          if (cmd === 'ping' && queued === null) {
            write(reply.simple('PONG'));
            continue;
          }
          if (queued !== null && cmd !== 'exec' && cmd !== 'discard') {
            if (cmd === 'multi') {
              write(reply.error('ERR MULTI calls can not be nested'));
              continue;
            }
            if (!arity(args)) {
              write(reply.error(`ERR wrong number of arguments for '${cmd}' command`));
              continue;
            }
            queued.push(args);
            write(reply.simple('QUEUED'));
            continue;
          }
          if (cmd === 'multi') {
            queued = [];
            write(reply.simple('OK'));
            continue;
          }
          if (cmd === 'discard') {
            const had = queued !== null;
            queued = null;
            write(had ? reply.simple('OK') : reply.error('ERR DISCARD without MULTI'));
            continue;
          }
          if (cmd === 'exec') {
            if (queued === null) {
              write(reply.error('ERR EXEC without MULTI'));
              continue;
            }
            const batch = queued;
            queued = null;
            write(reply.array(batch.map(run)));
            continue;
          }
          write(run(args));
        }
      } catch (err) {
        socket.destroy(err);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });

  let address = null;
  return {
    keys,
    calls,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          address = server.address();
          resolve(address);
        });
      });
    },
    url(db = 0) {
      const auth = password === null ? '' : `:${encodeURIComponent(password)}@`;
      return `redis://${auth}127.0.0.1:${address.port}${db === 0 ? '' : `/${db}`}`;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
    advance(ms) {
      extra += ms;
    },
    dropConnections() {
      for (const socket of sockets) socket.destroy();
    },
    setSilent(on) {
      silent = on;
    },
    setByteByByte(on) {
      byteByByte = on;
    },
    sendRaw(text) {
      for (const socket of sockets) socket.write(text, 'utf8');
    },
  };
}

module.exports = { createFakeRedis, CommandReader };
