const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const root = path.join(__dirname, "..");

function loadWith(environment, source = "require('./supabase.js')") {
  return spawnSync(process.execPath, ["-e", source], {
    cwd: root,
    env: environment,
    encoding: "utf8"
  });
}

test("Supabase configuration rejects an unset or invalid environment", () => {
  const unset = { ...process.env };
  delete unset.HMS_ENVIRONMENT;
  const unsetResult = loadWith(unset);
  assert.notEqual(unsetResult.status, 0);
  assert.match(unsetResult.stderr, /HMS_ENVIRONMENT must be production or staging/);

  const invalidResult = loadWith({ ...process.env, HMS_ENVIRONMENT: "prod" });
  assert.notEqual(invalidResult.status, 0);
  assert.match(invalidResult.stderr, /HMS_ENVIRONMENT must be production or staging/);
});

test("staging refuses to start without its protected local configuration file", () => {
  const missingLocalConfig = path.join(
    os.tmpdir(),
    `hms-staging-config-missing-${process.pid}-${Date.now()}`
  );
  const result = loadWith({
    ...process.env,
    HMS_ENVIRONMENT: "staging",
    LOCALAPPDATA: missingLocalConfig
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Protected staging configuration file is required/);
});

test("Vercel loads production Supabase settings from environment variables", () => {
  const environment = {
    ...process.env,
    VERCEL: "1",
    HMS_ENVIRONMENT: "production",
    SUPABASE_URL: "https://nqjoihomdalfswoidzme.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-only-service-role-key"
  };
  delete environment.LOCALAPPDATA;

  const result = loadWith(environment, "require('./supabase.js').getSupabaseClient()");
  assert.equal(result.status, 0, result.stderr);
});

test("request-scoped actor assertion reaches only that RPC client request", () => {
  const source = `
    const requests = [];
    global.fetch = async (url, options) => {
      requests.push(Object.fromEntries(new Headers(options.headers).entries()));
      return new Response(JSON.stringify({ data: null }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };
    const { getSupabaseClient } = require("./supabase.js");
    (async () => {
      const signed = getSupabaseClient({
        "X-HMS-Actor-Assertion": "test-assertion-token"
      });
      await signed.rpc("signed_test_rpc", {});
      const ordinary = getSupabaseClient();
      await ordinary.rpc("ordinary_test_rpc", {});
      process.stdout.write(JSON.stringify(requests));
    })().catch(error => {
      process.stderr.write(error.stack || String(error));
      process.exitCode = 1;
    });
  `;
  const environment = {
    ...process.env,
    VERCEL: "1",
    HMS_ENVIRONMENT: "production",
    SUPABASE_URL: "https://nqjoihomdalfswoidzme.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-only-service-role-key"
  };
  delete environment.LOCALAPPDATA;

  const result = loadWith(environment, source);
  assert.equal(result.status, 0, result.stderr);
  const requests = JSON.parse(result.stdout);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]["x-hms-actor-assertion"], "test-assertion-token");
  assert.equal(requests[1]["x-hms-actor-assertion"], undefined);
});

test("request-scoped Supabase client rejects unexpected or missing assertion headers", () => {
  const source = `
    const { getSupabaseClient } = require("./supabase.js");
    for (const headers of [
      {},
      { "X-HMS-Actor-Assertion": "" },
      { "X-HMS-Actor-Assertion": "token", Authorization: "Bearer forged" }
    ]) {
      try {
        getSupabaseClient(headers);
        process.exitCode = 1;
      } catch (error) {
        if (!/Invalid request-scoped Supabase headers/.test(error.message)) {
          process.stderr.write(error.stack || String(error));
          process.exitCode = 1;
        }
      }
    }
  `;
  const environment = {
    ...process.env,
    VERCEL: "1",
    HMS_ENVIRONMENT: "production",
    SUPABASE_URL: "https://nqjoihomdalfswoidzme.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-only-service-role-key"
  };
  delete environment.LOCALAPPDATA;

  const result = loadWith(environment, source);
  assert.equal(result.status, 0, result.stderr);
});
