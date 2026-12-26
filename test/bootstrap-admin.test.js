const assert = require("node:assert/strict");
const test = require("node:test");

const appPath = require.resolve("../app.js");
const supabasePath = require.resolve("../supabase.js");
let activeClient;

require.cache[supabasePath] = {
  id: supabasePath,
  filename: supabasePath,
  loaded: true,
  exports: { getSupabaseClient: () => activeClient }
};

class FakeQuery {
  constructor(client, table) {
    this.client = client;
    this.table = table;
    this.filters = [];
    this.limitValue = null;
  }

  select() { return this; }

  eq(column, value) {
    this.filters.push([column, value]);
    return this;
  }

  limit(value) {
    this.limitValue = value;
    return this;
  }

  then(resolve, reject) {
    let rows = this.client.tables[this.table] || [];
    rows = rows.filter(row =>
      this.filters.every(([column, value]) => row[column] === value)
    );
    if (this.limitValue !== null) rows = rows.slice(0, this.limitValue);
    return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
  }
}

function makeClient() {
  return {
    tables: {
      app_users: [{ id: "existing-admin-id", username: "existing-admin", role: "Admin" }]
    },
    rpcCalls: [],
    from(table) {
      return new FakeQuery(this, table);
    },
    async rpc(name, args) {
      this.rpcCalls.push({ name, args });
      return { data: null, error: null };
    }
  };
}

function loadApp() {
  delete require.cache[appPath];
  return require(appPath);
}

test("production initialization keeps an existing administrator and does not require bootstrap credentials", async () => {
  const previousEnvironment = {
    NODE_ENV: process.env.NODE_ENV,
    JWT_SECRET: process.env.JWT_SECRET,
    BOOTSTRAP_ADMIN_USERNAME: process.env.BOOTSTRAP_ADMIN_USERNAME,
    BOOTSTRAP_ADMIN_PASSWORD: process.env.BOOTSTRAP_ADMIN_PASSWORD,
    VERCEL: process.env.VERCEL
  };
  process.env.NODE_ENV = "production";
  process.env.JWT_SECRET = "bootstrap-tests-only-secret-at-least-32";
  delete process.env.BOOTSTRAP_ADMIN_USERNAME;
  delete process.env.BOOTSTRAP_ADMIN_PASSWORD;

  try {
    activeClient = makeClient();
    await loadApp().initialize();
    assert.deepEqual(activeClient.rpcCalls, []);

    process.env.BOOTSTRAP_ADMIN_USERNAME = "new-bootstrap-admin";
    process.env.BOOTSTRAP_ADMIN_PASSWORD = "bootstrap-test-password";
    activeClient = makeClient();
    await loadApp().initialize();
    assert.deepEqual(activeClient.rpcCalls, []);

    process.env.NODE_ENV = "test";
    process.env.VERCEL = "1";
    delete process.env.JWT_SECRET;
    await assert.rejects(
      loadApp().initialize(),
      /JWT_SECRET must be configured in production/
    );

    process.env.JWT_SECRET = "bootstrap-tests-only-secret-at-least-32";
    delete process.env.BOOTSTRAP_ADMIN_USERNAME;
    delete process.env.BOOTSTRAP_ADMIN_PASSWORD;
    activeClient = {
      ...makeClient(),
      tables: { app_users: [] }
    };
    await assert.rejects(loadApp().initialize(), /No administrator exists/);
  } finally {
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    activeClient = null;
    delete require.cache[appPath];
  }
});
