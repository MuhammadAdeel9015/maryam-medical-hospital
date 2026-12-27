'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// Use the real staging URL guard with fake credentials and a stub fetch.
// No network request or real Supabase secret is used.
process.env.HMS_ENVIRONMENT = 'staging';
process.env.VERCEL = '1';
process.env.SUPABASE_URL = 'https://iqjhfujkydczrfsarnth.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-role-key';

const captured = [];
const originalFetch = global.fetch;
global.fetch = async (url, init = {}) => {
  const headers = new Headers(init.headers);
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch {}
  captured.push({ url: String(url), method: init.method, headers, body });
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
};

const { getSupabaseClient } = require('../supabase');

test.after(() => { global.fetch = originalFetch; });

test('request-scoped assertions reach only their own concurrent RPCs', async () => {
  captured.length = 0;
  const assertionA = 'assertion-for-request-A';
  const assertionB = 'assertion-for-request-B';

  const clientA = getSupabaseClient({ 'X-HMS-Actor-Assertion': assertionA });
  const clientB = getSupabaseClient({ 'X-HMS-Actor-Assertion': assertionB });
  const sharedClient = getSupabaseClient();

  const [a, b, shared] = await Promise.all([
    clientA.rpc('phase2_header_probe', { request_id: 'A' }),
    clientB.rpc('phase2_header_probe', { request_id: 'B' }),
    sharedClient.rpc('phase2_header_probe', { request_id: 'shared' })
  ]);

  for (const result of [a, b, shared]) {
    assert.ifError(result.error);
    assert.deepEqual(result.data, { ok: true });
  }

  const byRequest = new Map(captured.map(entry => [entry.body?.request_id, entry]));
  assert.equal(captured.length, 3, 'exactly three RPC requests should be sent');
  assert.equal(byRequest.get('A')?.method, 'POST');
  assert.equal(byRequest.get('B')?.method, 'POST');
  assert.equal(byRequest.get('shared')?.method, 'POST');
  assert.equal(byRequest.get('A')?.headers.get('x-hms-actor-assertion'), assertionA);
  assert.equal(byRequest.get('B')?.headers.get('x-hms-actor-assertion'), assertionB);
  assert.equal(byRequest.get('shared')?.headers.has('x-hms-actor-assertion'), false,
    'the shared/default client must not inherit a request assertion');
});
