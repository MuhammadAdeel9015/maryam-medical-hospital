const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const jwt = require("jsonwebtoken");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "inventory-route-tests-only-secret";
process.env.HMS_INVENTORY_HMAC_SECRET = "test-only-hmac-secret-32-bytes-minimum";

let activeClient;
const supabasePath = require.resolve("../supabase.js");
require.cache[supabasePath] = {
  id: supabasePath,
  filename: supabasePath,
  loaded: true,
  exports: { getSupabaseClient: () => activeClient }
};

const { app } = require("../app.js");

const ids = {
  user: "11111111-1111-4111-8111-111111111111",
  patient: "22222222-2222-4222-8222-222222222222",
  medicine: "33333333-3333-4333-8333-333333333333",
  sale: "44444444-4444-4444-8444-444444444444"
};
const user = {
  id: ids.user,
  legacy_id: "U-STAGING-1",
  username: "test-pharmacy",
  role: "Pharmacy Staff",
  active: true,
  doctor_id: null
};
const medicineRow = stock => ({
  id: ids.medicine,
  legacy_id: "M-STAGING-1",
  name: "Synthetic medicine",
  category: "Tablet",
  price: 4.5,
  stock,
  low_stock_threshold: 3,
  active: true
});
const patient = {
  id: ids.patient,
  legacy_id: "P-STAGING-1",
  name: "Synthetic patient"
};

class FakeQuery {
  constructor(client, table) {
    this.client = client;
    this.table = table;
    this.filters = [];
  }

  select() { return this; }
  eq(column, value) {
    this.filters.push([column, value]);
    return this;
  }

  async maybeSingle() {
    const rows = this.client.tables[this.table] || [];
    const row = rows.find(candidate =>
      this.filters.every(([column, value]) => candidate[column] === value)
    ) || null;
    return { data: row, error: null };
  }

  update() {
    this.client.directWrites.push({ table: this.table, operation: "update" });
    return this;
  }

  insert() {
    this.client.directWrites.push({ table: this.table, operation: "insert" });
    return this;
  }
}

function makeClient(handlers, medicines = [medicineRow(10)]) {
  const client = {
    tables: {
      app_users: [user],
      medicines,
      patients: [patient],
      sales: []
    },
    calls: [],
    directWrites: [],
    from(table) {
      return new FakeQuery(this, table);
    },
    async rpc(name, args) {
      this.calls.push({ name, args });
      const handler = handlers[name];
      return handler ? handler(args, this) : { data: null, error: null };
    }
  };
  return client;
}

async function withServer(client, run) {
  activeClient = client;
  const server = app.listen(0);
  await new Promise(resolve => server.once("listening", resolve));
  const token = jwt.sign({ id: user.legacy_id }, process.env.JWT_SECRET);
  const request = (method, route, body) => fetch(
    `http://127.0.0.1:${server.address().port}${route}`,
    {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    }
  );
  try {
    await run(request, client);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    activeClient = null;
  }
}

test("medicine opening stock is sent to the transactional RPC with the authenticated actor", async () => {
  const client = makeClient({
    create_medicine: async args => ({
      data: {
        ...medicineRow(args.p_stock),
        name: args.p_name,
        price: args.p_price,
        low_stock_threshold: args.p_low_stock_threshold,
        legacy_id: "M-NEW"
      },
      error: null
    })
  }, []);

  await withServer(client, async request => {
    const response = await request("POST", "/api/medicines", {
      name: "Opening stock item",
      category: "Tablet",
      price: 5,
      stock: 8,
      actor_user_id: "forged-body-actor"
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      id: "M-NEW",
      name: "Opening stock item",
      category: "Tablet",
      price: 5,
      stock: 8,
      threshold: 10,
      active: true
    });
  });

  assert.equal(client.calls[0].name, "create_medicine");
  assert.equal(client.calls[0].args.p_stock, 8);
  assert.equal(client.calls[0].args.p_actor_user_id, ids.user);
  assert.equal(client.directWrites.length, 0);
});

test("medicine edit passes only requested fields, preserving concurrent stock changes", async () => {
  const client = makeClient({
    update_medicine: async (args, db) => {
      const current = db.tables.medicines[0];
      return { data: { ...current, ...args.p_updates }, error: null };
    }
  });

  await withServer(client, async request => {
    const response = await request("PUT", "/api/medicines/M-STAGING-1", {
      name: "Renamed medicine",
      actor_user_id: "forged-body-actor"
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).stock, 10);
  });

  assert.deepEqual(client.calls[0].args.p_updates, { name: "Renamed medicine" });
  assert.equal(client.calls[0].args.p_actor_user_id, ids.user);
  assert.equal(client.directWrites.length, 0);
});

test("absolute stock endpoint routes increases, decreases, and unchanged values through one RPC", async () => {
  const requestedStocks = [16, 4, 10];
  for (const stock of requestedStocks) {
    const client = makeClient({
      update_medicine: async (args, db) => ({
        data: { ...db.tables.medicines[0], ...args.p_updates },
        error: null
      })
    });
    await withServer(client, async request => {
      const response = await request("PATCH", "/api/medicines/M-STAGING-1/stock", { quantity: stock });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).stock, stock);
    });
    assert.equal(client.calls[0].name, "update_medicine");
    assert.deepEqual(client.calls[0].args.p_updates, { stock });
    assert.equal(client.calls[0].args.p_actor_user_id, ids.user);
    assert.equal(client.directWrites.length, 0);
  }
});

test("restock preserves its response and supplies the authenticated actor", async () => {
  const client = makeClient({
    adjust_medicine_stock: async args => ({
      data: { ...medicineRow(15), legacy_id: "M-STAGING-1" },
      error: null
    })
  });

  await withServer(client, async request => {
    const response = await request("POST", "/api/inventory/adjustments", {
      medicineId: "M-STAGING-1",
      quantity: 5,
      actor_user_id: "forged-body-actor"
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      medicine: {
        id: "M-STAGING-1",
        name: "Synthetic medicine",
        category: "Tablet",
        price: 4.5,
        stock: 15,
        threshold: 3,
        active: true
      },
      added: 5
    });
  });

  assert.equal(client.calls[0].name, "adjust_medicine_stock");
  assert.equal(client.calls[0].args.p_actor_user_id, ids.user);
  assert.equal(client.directWrites.length, 0);
});

test("sale is submitted once to its RPC and response mapping remains unchanged", async () => {
  const sale = {
    id: ids.sale,
    legacy_id: "S-STAGING-1",
    patient_id: ids.patient,
    medicine_id: ids.medicine,
    appointment_id: null,
    invoice_id: null,
    quantity: 2,
    unit_price: 4.5,
    amount: 9,
    sale_date: "2026-01-01T10:00:00.000Z",
    patients: patient,
    medicines: { ...medicineRow(8), legacy_id: "M-STAGING-1" },
    appointments: null,
    invoices: null
  };
  const client = makeClient({
    record_medicine_sale: async (args, db) => {
      db.tables.sales = [sale];
      return { data: sale, error: null };
    }
  });

  await withServer(client, async request => {
    const response = await request("POST", "/api/sales", {
      patientId: "P-STAGING-1",
      medicineId: "M-STAGING-1",
      quantity: 2,
      actor_user_id: "forged-body-actor"
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      id: "S-STAGING-1",
      patientId: "P-STAGING-1",
      patientName: "Synthetic patient",
      medicineId: "M-STAGING-1",
      medicineName: "Synthetic medicine",
      appointmentId: null,
      quantity: 2,
      unitPrice: 4.5,
      amount: 9,
      date: "2026-01-01T10:00:00.000Z",
      invoiceId: null
    });
  });

  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].name, "record_medicine_sale");
  assert.equal(client.calls[0].args.p_actor_user_id, ids.user);
  assert.equal(client.directWrites.length, 0);
});

test("sale RPC failure is returned as an error without a direct stock write", async () => {
  const client = makeClient({
    record_medicine_sale: async () => ({
      data: null,
      error: { code: "P0001", message: "INSUFFICIENT_MEDICINE_STOCK" }
    })
  });

  await withServer(client, async request => {
    const response = await request("POST", "/api/sales", {
      patientId: "P-STAGING-1",
      medicineId: "M-STAGING-1",
      quantity: 2
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { message: "Insufficient medicine stock" });
  });

  assert.equal(client.calls.length, 1);
  assert.equal(client.directWrites.length, 0);
});

test("stock RPC failure does not return a successful update or write directly", async () => {
  const client = makeClient({
    update_medicine: async () => ({
      data: null,
      error: { code: "P0001", message: "MEDICINE_NOT_FOUND" }
    })
  });

  await withServer(client, async request => {
    const response = await request("PATCH", "/api/medicines/M-STAGING-1/stock", { quantity: 12 });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { message: "Medicine not found" });
  });

  assert.equal(client.calls.length, 1);
  assert.equal(client.directWrites.length, 0);
});

test("baseline encodes transactional movement snapshots and keeps sale deduction in the trigger", () => {
  const baseline = fs.readFileSync(
    path.join(__dirname, "..", "maryam_hms_staging_baseline.sql"),
    "utf8"
  );
  const functionBody = name => {
    const start = baseline.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
    assert.notEqual(start, -1, `${name} definition exists`);
    const end = baseline.indexOf("$function$;", start);
    assert.notEqual(end, -1, `${name} body is terminated`);
    return baseline.slice(start, end);
  };
  const create = functionBody("create_medicine");
  const update = functionBody("update_medicine");
  const restock = functionBody("adjust_medicine_stock");
  const saleRpc = functionBody("record_medicine_sale");
  const trigger = functionBody("apply_sale_stock");

  assert.match(baseline, /previous_stock integer,\s*resulting_stock integer/s);
  assert.match(baseline, /inventory_movements_quantity_check CHECK \(quantity > 0\)/);
  assert.match(create, /IF p_stock > 0 THEN[\s\S]*?'Restock', p_stock, 0, p_stock/);
  assert.match(update, /IF v_stock <> v_previous_stock THEN/);
  assert.match(update, /abs\(v_stock - v_previous_stock\)/);
  assert.match(update, /WHEN 'Restock' THEN 'Stock increased'/);
  assert.match(restock, /'Restock', p_quantity, v_previous_stock, v_medicine\.stock/);
  assert.match(trigger, /SET stock = m\.stock - NEW\.quantity/);
  assert.match(trigger, /'Sale', NEW\.quantity, v_previous_stock, v_resulting_stock/);
  assert.doesNotMatch(saleRpc, /UPDATE public\.medicines/);
  for (const body of [create, update, restock, saleRpc, trigger]) {
    assert.match(body, /SECURITY INVOKER/);
  }
  assert.match(create, /'Opening stock', p_actor_user_id/);
  assert.match(update, /p_actor_user_id\s*\n\s*\);/);
  assert.match(restock, /'Inventory adjustment', p_actor_user_id/);
  assert.match(trigger, /v_resulting_stock,\s*NEW\.id,[\s\S]*?v_actor_user_id/);
  assert.match(baseline, /REVOKE ALL ON FUNCTION public\.create_medicine[\s\S]*?FROM PUBLIC, anon, authenticated/);
  assert.match(baseline, /REVOKE ALL ON FUNCTION public\.update_medicine[\s\S]*?FROM PUBLIC, anon, authenticated/);

  const rollback = fs.readFileSync(
    path.join(__dirname, "..", "maryam_hms_staging_rollback.sql"),
    "utf8"
  );
  assert.match(rollback, /DROP FUNCTION IF EXISTS public\.update_medicine\(uuid, jsonb, uuid\)/);
  assert.match(
    rollback,
    /DROP FUNCTION IF EXISTS public\.create_medicine\(text, text, text, numeric, integer, integer, uuid\)/
  );
  assert.doesNotMatch(rollback, /^\s*DROP .*\bCASCADE\b/gim);
});
