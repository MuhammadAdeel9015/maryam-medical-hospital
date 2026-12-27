"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { canonicalize, sha256Canonical, signAssertion, verifyAssertion } = require("../inventory-assertion");

const secret = "test-only-secret-with-at-least-32-bytes-long";

test("canonical JSON sorts object keys recursively and preserves array order", () => {
  assert.equal(canonicalize({ z: 1, a: { y: true, x: 2 }, list: [3, 1] }),
    '{"a":{"x":2,"y":true},"list":[3,1],"z":1}');
});

test("canonical hash is independent of object insertion order", () => {
  assert.equal(sha256Canonical({ b: 2, a: 1 }), sha256Canonical({ a: 1, b: 2 }));
});

test("canonical JSON normalizes negative zero", () => {
  assert.equal(canonicalize({ value: -0 }), '{"value":0}');
});

test("canonical JSON rejects undefined, sparse arrays and non-finite numbers", () => {
  assert.throws(() => canonicalize({ missing: undefined }), /undefined/);
  assert.throws(() => canonicalize([undefined]), /sparse or undefined/);
  const sparse = [];
  sparse.length = 1;
  assert.throws(() => canonicalize(sparse), /sparse or undefined/);
  assert.throws(() => canonicalize({ value: Infinity }), /non-finite/);
});

test("canonical JSON rejects non-plain objects, symbol keys and circular values", () => {
  assert.throws(() => canonicalize(new Date()), /plain objects/);
  assert.throws(() => canonicalize({ [Symbol("hidden")]: true }), /symbol keys/);
  const circular = {};
  circular.self = circular;
  assert.throws(() => canonicalize(circular), /circular/);
});

test("HMAC assertion round-trips and rejects a modified signature", () => {
  const payload = { v: 1, kid: "test", sub: "actor-id", op: "record_medicine_sale", args_hash: "abc", jti: "nonce", iat: 1, exp: 2 };
  const token = signAssertion(payload, secret);
  assert.deepEqual(verifyAssertion(token, secret), payload);
  const [body, signature] = token.split(".");
  const replacement = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
  assert.equal(verifyAssertion(body + "." + replacement, secret), null);
  assert.equal(verifyAssertion(token, secret + "-wrong"), null);
});

test("HMAC verification rejects non-canonical signed JSON", () => {
  const body = Buffer.from('{"z":1,"a":2}', "utf8").toString("base64url");
  const signature = require("node:crypto").createHmac("sha256", secret).update(body, "ascii").digest("base64url");
  assert.equal(verifyAssertion(body + "." + signature, secret), null);
});

test("HMAC signing rejects short secrets", () => {
  assert.throws(() => signAssertion({}, "short"), /32 bytes/);
});
