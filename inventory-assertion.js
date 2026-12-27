"use strict";

const crypto = require("crypto");

function canonicalize(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON does not allow non-finite numbers");
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) return "[" + value.map(item => {
    if (item === undefined) throw new TypeError("Canonical JSON does not allow undefined array values");
    return canonicalize(item);
  }).join(",") + "]";
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map(key => {
      if (value[key] === undefined) throw new TypeError("Canonical JSON does not allow undefined object values");
      return JSON.stringify(key) + ":" + canonicalize(value[key]);
    }).join(",") + "}";
  }
  throw new TypeError("Unsupported value in canonical JSON");
}

function sha256Canonical(value) {
  return crypto.createHash("sha256").update(canonicalize(value), "utf8").digest("hex");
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
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (canonicalize(payload) !== Buffer.from(parts[0], "base64url").toString("utf8")) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

module.exports = { canonicalize, sha256Canonical, signAssertion, verifyAssertion };
