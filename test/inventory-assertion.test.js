'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { canonicalJson, canonicalNumber, sha256Hex, buildAssertion } = require('../security/inventory-assertion');

const secret = 'test-only-secret-with-at-least-32-bytes-long';
const actorUserId = '123e4567-e89b-42d3-a456-426614174000';

test('canonical JSON sorts UTF-8 object keys recursively and preserves array order', () => {
  assert.equal(canonicalJson({ z: 1, a: { y: true, x: 2 }, list: [3, 1] }),
    '{"a":{"x":2,"y":true},"list":[3,1],"z":1}');
});

test('canonical JSON normalizes decimal and negative zero representations', () => {
  assert.equal(canonicalNumber(-0), '0');
  assert.equal(canonicalNumber(1.2300), '1.23');
  assert.equal(canonicalNumber(1e-7), '0.0000001');
});

test('canonical hash is stable regardless of object insertion order', () => {
  assert.equal(
    sha256Hex(canonicalJson({ b: 2, a: 1 })),
    sha256Hex(canonicalJson({ a: 1, b: 2 }))
  );
});

test('assertion binds actor, operation, canonical args, nonce and short expiry', () => {
  const args = { p_quantity: 2, p_medicine_id: 'm1' };
  const token = buildAssertion({
    actorUserId, operation: 'record_medicine_sale', args, secret,
    nowSeconds: 1000, ttlSeconds: 45,
    jti: '123e4567-e89b-42d3-a456-426614174001'
  });
  const [encodedPayload, encodedSignature] = token.split('.');
  const payloadText = Buffer.from(encodedPayload, 'base64url').toString('utf8');
  const payload = JSON.parse(payloadText);
  assert.deepEqual(payload, {
    v: 1, kid: 'hms_inventory_v1', sub: actorUserId,
    op: 'record_medicine_sale',
    args_hash: sha256Hex(canonicalJson(args)),
    jti: '123e4567-e89b-42d3-a456-426614174001',
    iat: 1000, exp: 1045
  });
  const expected = crypto.createHmac('sha256', secret).update(payloadText, 'utf8').digest('base64url');
  assert.equal(encodedSignature, expected);
});

test('assertion rejects a short secret and invalid TTL', () => {
  assert.throws(() => buildAssertion({
    actorUserId, operation: 'record_medicine_sale', args: {}, secret: 'short'
  }), /32 bytes/);
  assert.throws(() => buildAssertion({
    actorUserId, operation: 'record_medicine_sale', args: {}, secret, ttlSeconds: 61
  }), /1\.\.60/);
});
