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
