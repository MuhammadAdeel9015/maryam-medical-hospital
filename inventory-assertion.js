"use strict";

const crypto = require("crypto");

function canonicalize(value) {
  const ancestors = new Set();

  function encode(current) {
    if (current === null || typeof current === "string" || typeof current === "boolean") {
      return JSON.stringify(current);
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw new TypeError("Canonical JSON does not allow non-finite numbers");
      return JSON.stringify(Object.is(current, -0) ? 0 : current);
    }
    if (Array.isArray(current)) {
      if (ancestors.has(current)) throw new TypeError("Canonical JSON does not allow circular values");
      ancestors.add(current);
      const values = [];
      for (let index = 0; index < current.length; index++) {
        if (!Object.prototype.hasOwnProperty.call(current, index) || current[index] === undefined) {
          throw new TypeError("Canonical JSON does not allow sparse or undefined array values");
        }
        values.push(encode(current[index]));
      }
      ancestors.delete(current);
      return "[" + values.join(",") + "]";
    }
    if (typeof current === "object") {
      const prototype = Object.getPrototypeOf(current);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("Canonical JSON only accepts plain objects");
      }
      if (ancestors.has(current)) throw new TypeError("Canonical JSON does not allow circular values");
      if (Object.getOwnPropertySymbols(current).length) {
        throw new TypeError("Canonical JSON does not allow symbol keys");
      }
      ancestors.add(current);
      const keys = Object.keys(current).sort();
      const result = keys.map(key => {
        if (current[key] === undefined) {
          throw new TypeError("Canonical JSON does not allow undefined object values");
        }
        return JSON.stringify(key) + ":" + encode(current[key]);
      });
      ancestors.delete(current);
      return "{" + result.join(",") + "}";
    }
    throw new TypeError("Unsupported value in canonical JSON");
  }

  return encode(value);
}

function sha256Canonical(value) {
  return crypto.createHash("sha256").update(canonicalize(value), "utf8").digest("hex");
}

function createAssertionPayload({
  actorUserId,
  operation,
  args,
  kid,
  ttlSeconds = 60,
  nowSeconds = Math.floor(Date.now() / 1000),
  nonce = crypto.randomUUID()
}) {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (typeof actorUserId !== "string" || !uuidPattern.test(actorUserId)) {
    throw new TypeError("A valid authenticated actor UUID is required");
  }
  if (typeof operation !== "string" || !/^[a-z][a-z0-9_]{0,62}$/.test(operation)) {
    throw new TypeError("A valid RPC operation name is required");
  }
  if (typeof kid !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(kid)) {
    throw new TypeError("A valid signing key identifier is required");
  }
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 1) {
    throw new TypeError("Assertion issue time must be a positive integer");
  }
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 120) {
    throw new TypeError("Assertion TTL must be between 1 and 120 seconds");
  }
  if (typeof nonce !== "string" || !uuidPattern.test(nonce)) {
    throw new TypeError("Assertion nonce must be a UUID");
  }

  return {
    v: 1,
    kid,
    sub: actorUserId,
    op: operation,
    args_hash: sha256Canonical(args),
    jti: nonce,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds
  };
}

function signAssertion(payload, secret) {
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("HMS inventory signing secret must contain at least 32 bytes");
  }
  const encoded = Buffer.from(canonicalize(payload), "utf8").toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encoded, "ascii").digest("base64url");
  return encoded + "." + signature;
}

function verifyAssertion(token, secret) {
  if (typeof token !== "string" || typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = crypto.createHmac("sha256", secret).update(parts[0], "ascii").digest();
  let actual;
  try {
    actual = Buffer.from(parts[1], "base64url");
  } catch (_) {
    return null;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const decoded = Buffer.from(parts[0], "base64url").toString("utf8");
    const payload = JSON.parse(decoded);
    if (canonicalize(payload) !== decoded) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

module.exports = { canonicalize, sha256Canonical, createAssertionPayload, signAssertion, verifyAssertion };
