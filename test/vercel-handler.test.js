const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "vercel-handler-tests-only-secret";

const supabasePath = require.resolve("../supabase.js");
require.cache[supabasePath] = {
  id: supabasePath,
  filename: supabasePath,
  loaded: true,
  exports: { getSupabaseClient: () => { throw new Error("Unexpected database access"); } }
};

const appModule = require("../app.js");
appModule.initialize = () => Promise.resolve();
const handler = require("../api/index.js");

test("Vercel handler serves API health and the frontend entry point", async () => {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const health = await fetch(`${origin}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "OK");

    const frontend = await fetch(origin);
    assert.equal(frontend.status, 200);
    assert.match(await frontend.text(), /const API = "\/api"/);
  } finally {
    await new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())
    );
  }
});
