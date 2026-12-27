'use strict';
const crypto = require('node:crypto');

const KEY_ID = 'hms_inventory_v1';
const VERSION = 1;
const MAX_TTL_SECONDS = 60;

function expandExponent(value) {
  const s = String(value).toLowerCase();
  if (!s.includes('e')) return s;
  const [mantissa, exponentText] = s.split('e');
  const exponent = Number(exponentText);
  const sign = mantissa.startsWith('-') ? '-' : '';
  const unsigned = sign ? mantissa.slice(1) : mantissa;
  const [whole, fraction = ''] = unsigned.split('.');
  const digits = whole + fraction;
  const point = whole.length + exponent;
  if (point <= 0) return sign + '0.' + '0'.repeat(-point) + digits;
  if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
  return sign + digits.slice(0, point) + '.' + digits.slice(point);
}

function canonicalNumber(value) {
  if (!Number.isFinite(value)) throw new TypeError('JSON numbers must be finite');
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new TypeError('Integer JSON numbers must be safe integers');
  }
  let s = expandExponent(value.toString());
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (s === '-0' || s === '') return '0';
  return s;
}

function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return canonicalNumber(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  throw new TypeError(`Unsupported JSON value: ${typeof value}`);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function buildAssertion({ actorUserId, operation, args, secret, nowSeconds = Math.floor(Date.now() / 1000), ttlSeconds = 45, jti = crypto.randomUUID() }) {
  if (!secret || Buffer.byteLength(secret, 'utf8') < 32) throw new Error('HMS_INVENTORY_HMAC_SECRET must be at least 32 bytes');
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) throw new Error('ttlSeconds must be 1..60');
  const payload = {
    v: VERSION,
    kid: KEY_ID,
    sub: String(actorUserId).toLowerCase(),
    op: operation,
    args_hash: sha256Hex(canonicalJson(args)),
    jti,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds
  };
  const payloadText = canonicalJson(payload);
  const signature = crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(payloadText, 'utf8').digest();
  return Buffer.from(payloadText, 'utf8').toString('base64url') + '.' + signature.toString('base64url');
}

module.exports = { KEY_ID, canonicalJson, canonicalNumber, sha256Hex, buildAssertion };
