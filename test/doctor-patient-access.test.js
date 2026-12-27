const assert = require("node:assert/strict");
const test = require("node:test");
const jwt = require("jsonwebtoken");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "doctor-patient-access-tests-only-secret";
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
  doctor: "11111111-1111-4111-8111-111111111111",
  otherDoctor: "12111111-1111-4111-8111-111111111111",
  admin: "13111111-1111-4111-8111-111111111111",
  receptionist: "14111111-1111-4111-8111-111111111111",
  pharmacy: "15111111-1111-4111-8111-111111111111",
  patient1: "22222222-2222-4222-8222-222222222222",
  patient2: "23222222-2222-4222-8222-222222222222",
  patient3: "24222222-2222-4222-8222-222222222222",
  patient4: "25222222-2222-4222-8222-222222222222",
  medicine: "33333333-3333-4333-8333-333333333333",
  sale: "44444444-4444-4444-8444-444444444444"
};

const users = [
  { id: ids.doctor, legacy_id: "U-DOCTOR", username: "doctor", role: "Doctor", active: true, doctor_id: ids.doctor },
  { id: ids.otherDoctor, legacy_id: "U-OTHER", username: "other-doctor", role: "Doctor", active: true, doctor_id: ids.otherDoctor },
  { id: ids.admin, legacy_id: "U-ADMIN", username: "admin", role: "Admin", active: true, doctor_id: null },
  { id: ids.receptionist, legacy_id: "U-RECEPTION", username: "receptionist", role: "Receptionist", active: true, doctor_id: null },
  { id: ids.pharmacy, legacy_id: "U-PHARMACY", username: "pharmacy", role: "Pharmacy Staff", active: true, doctor_id: null }
];

const patients = [
  { id: ids.patient1, legacy_id: "P-ASSIGNED", name: "Assigned Patient", phone: "1111111", gender: "Other" },
  { id: ids.patient2, legacy_id: "P-UNASSIGNED", name: "Unassigned Patient", phone: "2222222", gender: "Other" },
  { id: ids.patient3, legacy_id: "P-BOOKED", name: "Booked Patient", phone: "3333333", gender: "Other" },
  { id: ids.patient4, legacy_id: "P-CANCELLED", name: "Cancelled Patient", phone: "4444444", gender: "Other" }
];

const appointments = [
  { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", doctor_id: ids.doctor, patient_id: ids.patient1, status: "Scheduled" },
  { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", doctor_id: ids.doctor, patient_id: ids.patient1, status: "Completed" },
  { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", doctor_id: ids.otherDoctor, patient_id: ids.patient2, status: "Cancelled" },
  { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", doctor_id: ids.doctor, patient_id: ids.patient3, status: "Booked" },
  { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", doctor_id: ids.doctor, patient_id: ids.patient4, status: "Cancelled" }
];

const medicine = {
  id: ids.medicine,
  legacy_id: "M-1",
  name: "Test medicine",
  category: "Tablet",
  price: 2,
  stock: 5,
  low_stock_threshold: 1,
  active: true
};

class FakeQuery {
  constructor(client, table) {
    this.client = client;
    this.table = table;
    this.filters = [];
    this.limitValue = null;
    this.rangeValue = null;
    this.head = false;
  }

  select(_columns, options = {}) {
    this.head = Boolean(options.head);
    return this;
  }

  eq(column, value) {
    this.filters.push(row => row[column] === value);
    return this;
  }

  in(column, values) {
    this.filters.push(row => values.includes(row[column]));
    return this;
  }

  limit(value) {
    this.limitValue = value;
    return this;
  }

  range(start, end) {
    this.rangeValue = [start, end];
    return this;
  }

  order() { return this; }
  gte() { return this; }
  lte() { return this; }

  insert(values) {
    this.client.directWrites.push({ table: this.table, values });
    const inserted = Array.isArray(values) ? values : [values];
    this.client.tables[this.table].push(...inserted);
    this.inserted = inserted[0];
    return this;
  }

  matchingRows() {
    let rows = this.client.tables[this.table] || [];
    rows = rows.filter(row => this.filters.every(filter => filter(row)));
    if (this.limitValue !== null) rows = rows.slice(0, this.limitValue);
    if (this.rangeValue) rows = rows.slice(this.rangeValue[0], this.rangeValue[1] + 1);
    return rows;
  }

  async maybeSingle() {
    return { data: this.inserted || this.matchingRows()[0] || null, error: null };
  }

  async single() {
    return { data: this.inserted || this.matchingRows()[0] || null, error: null };
  }

  then(resolve, reject) {
    const rows = this.matchingRows();
    return Promise.resolve({
      data: this.head ? null : rows,
      count: rows.length,
      error: null
    }).then(resolve, reject);
  }
}

function makeClient() {
  return {
    tables: {
      app_users: users.map(row => ({ ...row })),
      doctors: [
        { id: ids.doctor, legacy_id: "D-1", name: "Doctor One" },
        { id: ids.otherDoctor, legacy_id: "D-2", name: "Doctor Two" }
      ],
      patients: patients.map(row => ({ ...row })),
      appointments: appointments.map(row => ({ ...row })),
      medical_notes: [
        { id: "note-1", patient_id: ids.patient1, note: "Assigned history", actor_username: "doctor", created_at: "2026-01-01" }
      ],
      medicines: [{ ...medicine }],
      sales: []
    },
    directWrites: [],
    rpcCalls: [],
    from(table) {
      return new FakeQuery(this, table);
    },
    async rpc(name, args) {
      this.rpcCalls.push({ name, args });
      if (name === "record_medicine_sale") {
        const sale = {
          id: ids.sale,
          legacy_id: "S-1",
          patient_id: args.p_patient_id,
          medicine_id: args.p_medicine_id,
          appointment_id: args.p_appointment_id,
          invoice_id: null,
          quantity: args.p_quantity,
          unit_price: 2,
          amount: args.p_quantity * 2,
          sale_date: "2026-01-01T10:00:00Z",
          patients: { ...this.tables.patients.find(row => row.id === args.p_patient_id) },
          medicines: { ...medicine },
          appointments: null,
          invoices: null
        };
        this.tables.sales.push(sale);
        return { data: sale, error: null };
      }
      return { data: null, error: null };
    }
  };
}

async function withServer(role, run) {
  const identity = users.find(user => user.role === role);
  activeClient = makeClient();
  const server = app.listen(0);
  await new Promise(resolve => server.once("listening", resolve));
  const token = jwt.sign({ id: identity.legacy_id }, process.env.JWT_SECRET);
  const request = (method, route, body) => fetch(
    `http://127.0.0.1:${server.address().port}${route}`,
    {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }
  );
  try {
    await run(request, activeClient);
  } finally {
    await new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())
    );
    activeClient = null;
  }
}

test("Doctor sees assigned patients across appointment statuses, but not unassigned patients", async () => {
  await withServer("Doctor", async request => {
    const response = await request("GET", "/api/patients");
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.map(patient => patient.id).sort(), ["P-ASSIGNED", "P-BOOKED", "P-CANCELLED"]);
    assert.equal(result.some(patient => patient.id === "P-UNASSIGNED"), false);

    const search = await request("GET", "/api/patients?search=P-UNASSIGNED");
    assert.deepEqual(await search.json(), []);
  });
});

test("Doctor receives 403 when requesting an unassigned patient's history by changing the patient ID", async () => {
  await withServer("Doctor", async (request, client) => {
    for (const patientId of ["P-UNASSIGNED", ids.patient2]) {
      const response = await request("POST", `/api/patients/${patientId}/history`, {
        note: "Unauthorized note",
        doctorId: ids.otherDoctor
      });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { message: "Doctors can only access assigned patients" });
    }
    assert.equal(client.directWrites.length, 0);
  });
});

test("Doctor can read assigned patient history and add an assigned-patient note", async () => {
  await withServer("Doctor", async (request, client) => {
    const response = await request("POST", "/api/patients/P-ASSIGNED/history", { note: "Follow-up note" });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.id, "P-ASSIGNED");
    assert.ok(result.medicalHistory.some(note => note.note === "Assigned history"));
    assert.equal(client.directWrites.length, 1);
    assert.equal(client.directWrites[0].table, "medical_notes");
    assert.equal(client.directWrites[0].values.patient_id, ids.patient1);
    assert.equal(client.directWrites[0].values.actor_user_id, ids.doctor);
  });
});

test("Admin and Receptionist retain access to all patients and patient history", async () => {
  for (const role of ["Admin", "Receptionist"]) {
    await withServer(role, async request => {
      const listing = await request("GET", "/api/patients");
      assert.equal(listing.status, 200);
      assert.equal((await listing.json()).length, patients.length);

      const history = await request("POST", "/api/patients/P-UNASSIGNED/history", { note: "Authorized note" });
      assert.equal(history.status, 200);
    });
  }
});

test("Pharmacy Staff can continue a sale using the patient information returned by their workflow", async () => {
  await withServer("Pharmacy Staff", async (request, client) => {
    const listing = await request("GET", "/api/patients");
    assert.equal(listing.status, 200);
    assert.deepEqual(await listing.json(), patients.map(row => ({ id: row.legacy_id, name: row.name })));

    const sale = await request("POST", "/api/sales", {
      patientId: "P-UNASSIGNED",
      medicineId: "M-1",
      quantity: 2
    });
    assert.equal(sale.status, 201);
    assert.equal((await sale.json()).patientId, "P-UNASSIGNED");
    assert.equal(client.rpcCalls[0].name, "record_medicine_sale");
  });
});

test("Doctor dashboard counts only assigned patients and Doctor reports remain inaccessible", async () => {
  await withServer("Doctor", async request => {
    const dashboard = await request("GET", "/api/dashboard");
    assert.equal(dashboard.status, 200);
    assert.equal((await dashboard.json()).totalPatients, 3);

    const reports = await request("GET", "/api/reports");
    assert.equal(reports.status, 403);
  });
});
