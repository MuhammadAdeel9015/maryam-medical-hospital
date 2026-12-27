const path = require("path");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const { getSupabaseClient } = require("./supabase");
const { buildAssertion } = require("./security/inventory-assertion");

const app = express();
const roles = ["Admin", "Doctor", "Receptionist", "Pharmacy Staff"];
if (process.env.VERCEL === "1") app.set("trust proxy", 1);
function isProductionEnvironment() {
  return process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
}

const productionCorsOrigins = new Set(
  String(process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map(origin => origin.trim())
    .filter(Boolean)
);
const permissions = {
  Admin: ["dashboard", "patients", "doctors", "appointments", "tokens", "pharmacy", "inventory", "sales", "billing", "users", "reports", "access"],
  Doctor: ["dashboard", "patients", "doctors", "appointments", "tokens"],
  Receptionist: ["dashboard", "patients", "doctors", "appointments", "tokens", "billing"],
  "Pharmacy Staff": ["dashboard", "pharmacy", "inventory", "sales"]
};
const pageSize = 1000;

function isLocalDevelopmentOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch (_) {
    return false;
  }
}

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, false);
    const allowed = productionCorsOrigins.has(origin) ||
      (!isProductionEnvironment() && isLocalDevelopmentOrigin(origin));
    return callback(null, allowed);
  },
  optionsSuccessStatus: 204
}));
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  else if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({ message: "Request body must be a JSON object" });
  }
  return next();
});

function db() {
  return getSupabaseClient();
}

function isUuid(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function apiId(row) {
  return row ? row.legacy_id || row.id : null;
}

function newLegacyId(prefix) {
  return prefix + crypto.randomBytes(6).toString("hex");
}

async function newDoctorLegacyId() {
  const rows = await fetchRows("doctors", "legacy_id");
  const ids = new Set(rows.map(row => row.legacy_id).filter(Boolean));
  for (let number = 1; number <= 999; number++) {
    const id = "D" + String(number).padStart(3, "0");
    if (!ids.has(id)) return id;
  }
  return newLegacyId("D");
}

function databaseError(error, message, status) {
  const mappedRpcErrors = {
    APPOINTMENT_NOT_FOUND: [404, "Appointment not found"],
    APPOINTMENT_NOT_COMPLETED: [400, "Only completed appointments can be invoiced"],
    APPOINTMENT_NOT_ACTIVE: [400, "Appointment is not active"],
    DOCTOR_NOT_FOUND: [400, "Valid patient, active doctor and date required"],
    DOCTOR_TIME_OUTSIDE_WORKING_HOURS: [400, "Appointment time is outside the doctor's working hours"],
    DOCTOR_UNAVAILABLE_ON_DATE: [400, "Doctor is not available on the selected date"],
    DOCTOR_APPOINTMENT_FORBIDDEN: [403, "Doctors can only complete their own appointments"],
    DUPLICATE_PATIENT_APPOINTMENT: [409, "This patient already has an appointment with this doctor on that date"],
    INSUFFICIENT_MEDICINE_STOCK: [409, "Insufficient medicine stock"],
    INVALID_ADJUSTMENT_QUANTITY: [400, "Adjustment quantity must be a positive whole number"],
    INVALID_MEDICINE_INPUT: [400, "Valid medicine details required"],
    INVALID_APPOINTMENT_STATUS: [400, "Invalid appointment status"],
    INVALID_APPOINTMENT_DATE: [400, "Appointment date must be today or later"],
    INVALID_SALE_APPOINTMENT: [400, "Select a completed appointment for this patient"],
    INVALID_SALE_QUANTITY: [400, "Valid patient, medicine and positive quantity required"],
    INVALID_STOCK_ACTOR: [403, "Permission denied"],
    INVALID_USER_ACTOR: [403, "Permission denied"],
    INVALID_SALE_ACTOR: [403, "Permission denied"],
    INVOICE_ALREADY_EXISTS: [409, "Invoice already exists"],
    CONSULTATION_FEE_NOT_CONFIGURED: [409, "Consultation fee is not configured; invoice cannot be finalized"],
    MEDICINE_NOT_FOUND: [404, "Medicine not found"],
    NO_APPOINTMENT_DATE_AVAILABLE: [400, "No appointment date available"],
    PATIENT_NOT_FOUND: [400, "Valid patient, active doctor and date required"],
    USERNAME_ALREADY_EXISTS: [409, "Username already exists"]
  };
  const mapped = error && mappedRpcErrors[error.message];
  const mappedStatus = status || (error && error.code === "23505" ? 409 : error && error.code === "28000" ? 401 : mapped && mapped[0]) || 500;
  const mappedMessage = mapped ? mapped[1] : message;
  const safeError = new Error(mappedMessage || "Database request failed");
  safeError.status = mappedStatus;
  safeError.code = error && error.code;
  safeError.rpcMessage = error && error.message;
  return safeError;
}

function unwrap(result, message, status) {
  if (result.error) throw databaseError(result.error, message, status);
  return result.data;
}

async function fetchRows(table, columns, configure) {
  const rows = [];
  let start = 0;
  while (true) {
    let query = db().from(table).select(columns || "*");
    if (configure) query = configure(query);
    const data = unwrap(await query.range(start, start + pageSize - 1), `Unable to read ${table}`);
    rows.push(...(data || []));
    if (!data || data.length < pageSize) return rows;
    start += pageSize;
  }
}

async function rowByApiId(table, id, columns) {
  if (typeof id !== "string" || !id) return null;
  let query = db().from(table).select(columns || "*");
  query = isUuid(id) ? query.eq("id", id) : query.eq("legacy_id", id);
  return unwrap(await query.maybeSingle(), `Unable to read ${table}`);
}

async function insertRow(table, values, message, duplicateMessage) {
  const result = await db().from(table).insert(values).select("*").single();
  if (result.error) {
    const status = result.error.code === "23505" && duplicateMessage ? 409 : undefined;
    throw databaseError(result.error, duplicateMessage || message, status);
  }
  return result.data;
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function jwtSecret() {
  if (process.env.JWT_SECRET && (!isProductionEnvironment() || process.env.JWT_SECRET.length >= 32)) {
    return process.env.JWT_SECRET;
  }
  if (isProductionEnvironment()) {
    throw new Error("JWT_SECRET must be configured in production with at least 32 characters");
  }
  return "local-development-secret-do-not-use-in-production";
}

function publicUser(user) {
  return { id: apiId(user), username: user.username, role: user.role, active: user.active };
}

function timeValue(value) {
  return value ? String(value).slice(0, 5) : "";
}

function mapDoctor(row) {
  return {
    id: apiId(row),
    name: row.name,
    specialization: row.specialization || "",
    start: timeValue(row.start_time),
    end: timeValue(row.end_time),
    workingDays: row.working_days || [],
    fee: row.consultation_fee == null ? null : Number(row.consultation_fee),
    limit: row.daily_capacity,
    active: row.active
  };
}

function mapPatient(row, medicalHistory) {
  return {
    id: apiId(row),
    name: row.name,
    phone: row.phone,
    gender: row.gender,
    dob: row.date_of_birth || "",
    address: row.address || "",
    medicalHistory: medicalHistory || [],
    createdAt: row.created_at
  };
}

function mapAppointment(row) {
  const patient = row.patients || {};
  const doctor = row.doctors || {};
  return {
    id: apiId(row),
    patientId: apiId(patient) || row.patient_id,
    patientName: patient.name || "",
    doctorId: apiId(doctor) || row.doctor_id,
    doctorName: doctor.name || "",
    specialization: doctor.specialization || "",
    date: row.appointment_date,
    token: row.token,
    estimatedTime: timeValue(row.estimated_time),
    autoRescheduled: Boolean(row.auto_rescheduled),
    consultationFee: row.consultation_fee == null ? null : Number(row.consultation_fee),
    status: row.status === "Scheduled" ? "Booked" : row.status,
    createdAt: row.created_at
  };
}

function mapMedicine(row) {
  return {
    id: apiId(row),
    name: row.name,
    category: row.category,
    price: Number(row.price),
    stock: row.stock,
    threshold: row.low_stock_threshold,
    active: row.active
  };
}

function mapSale(row) {
  return {
    id: apiId(row),
    patientId: apiId(row.patients) || row.patient_id,
    patientName: row.patients && row.patients.name || "",
    medicineId: apiId(row.medicines) || row.medicine_id,
    medicineName: row.medicines && row.medicines.name || "",
    appointmentId: apiId(row.appointments) || row.appointment_id || null,
    quantity: row.quantity,
    unitPrice: Number(row.unit_price),
    amount: Number(row.amount),
    date: row.sale_date || row.created_at,
    invoiceId: apiId(row.invoices) || row.invoice_id || null
  };
}

function mapInvoice(row, items) {
  const patient = row.patients || {};
  return {
    id: apiId(row),
    patientId: apiId(patient) || row.patient_id,
    patientName: patient.name || "",
    appointmentId: apiId(row.appointments) || row.appointment_id,
    consultationFee: row.consultation_fee == null ? null : Number(row.consultation_fee),
    medicineCharges: Number(row.medicine_charges),
    items: items || [],
    total: row.total == null ? null : Number(row.total),
    date: row.invoice_date || row.created_at
  };
}

async function getPatient(row) {
  if (!row) return null;
  const notes = await fetchRows("medical_notes", "*", query => query.eq("patient_id", row.id));
  const history = notes.map(note => ({
    note: note.note,
    doctor: note.actor_username,
    date: note.created_at
  }));
  return mapPatient(row, history);
}

async function assignedPatientIds(doctorDbId) {
  if (!doctorDbId) return [];
  const appointments = await fetchRows(
    "appointments",
    "patient_id",
    query => query.eq("doctor_id", doctorDbId)
  );
  return [...new Set(appointments.map(row => row.patient_id).filter(Boolean))];
}

async function patientAssignedToDoctor(patientDbId, doctorDbId) {
  if (!doctorDbId) return false;
  const result = await db().from("appointments")
    .select("id")
    .eq("doctor_id", doctorDbId)
    .eq("patient_id", patientDbId)
    .limit(1)
    .maybeSingle();
  return Boolean(unwrap(result, "Unable to verify patient assignment"));
}

async function patientById(id) {
  return getPatient(await rowByApiId("patients", id));
}

async function medicineById(id) {
  const row = await rowByApiId("medicines", id);
  return row ? mapMedicine(row) : null;
}

async function appointmentByUuid(id) {
  const result = await db().from("appointments")
    .select("*, patients(id,legacy_id,name), doctors(id,legacy_id,name,specialization)")
    .eq("id", id)
    .maybeSingle();
  const row = unwrap(result, "Unable to read appointment");
  return row ? mapAppointment(row) : null;
}

async function appointmentByApiId(id) {
  const row = await rowByApiId(
    "appointments",
    id,
    "*, patients(id,legacy_id,name), doctors(id,legacy_id,name,specialization)"
  );
  return row ? mapAppointment(row) : null;
}

async function saleByUuid(id) {
  const result = await db().from("sales")
    .select("*, patients(id,legacy_id,name), medicines(id,legacy_id,name), appointments(id,legacy_id), invoices(id,legacy_id)")
    .eq("id", id)
    .maybeSingle();
  const row = unwrap(result, "Unable to read sale");
  return row ? mapSale(row) : null;
}

async function invoicesWithItems(configure) {
  const invoiceRows = await fetchRows(
    "invoices",
    "*, patients(id,legacy_id,name), appointments(id,legacy_id)",
    configure
  );
  if (!invoiceRows.length) return [];

  const invoiceIds = invoiceRows.map(row => row.id);
  const [itemRows, saleRows] = await Promise.all([
    fetchRows("invoice_items", "*", query => query.in("invoice_id", invoiceIds)),
    fetchRows(
      "sales",
      "*, patients(id,legacy_id,name), medicines(id,legacy_id,name), appointments(id,legacy_id), invoices(id,legacy_id)",
      query => query.in("invoice_id", invoiceIds)
    )
  ]);
  const itemsByInvoice = new Map();
  const salesByInvoice = new Map();
  for (const item of itemRows) {
    const group = itemsByInvoice.get(item.invoice_id) || [];
    group.push(item);
    itemsByInvoice.set(item.invoice_id, group);
  }
  for (const sale of saleRows) {
    const group = salesByInvoice.get(sale.invoice_id) || [];
    group.push(sale);
    salesByInvoice.set(sale.invoice_id, group);
  }

  return invoiceRows.map(invoice => {
    const sales = (salesByInvoice.get(invoice.id) || []).slice();
    const items = (itemsByInvoice.get(invoice.id) || []).map(item => {
      const index = sales.findIndex(sale =>
        sale.medicine_id === item.medicine_id &&
        sale.quantity === item.quantity &&
        Number(sale.amount) === Number(item.line_total)
      );
      const sale = index < 0 ? null : sales.splice(index, 1)[0];
      return {
        ...(sale ? { saleId: apiId(sale) } : {}),
        medicineName: item.medicine_name,
        quantity: item.quantity,
        amount: Number(item.line_total)
      };
    });
    return mapInvoice(invoice, items);
  });
}

async function findUserByUsername(username) {
  const users = await fetchRows("app_users");
  return users.find(user => user.username.toLowerCase() === username.toLowerCase()) || null;
}

let initialization;

function initialize() {
  if (!initialization) {
    initialization = (async () => {
      jwtSecret();
      const client = db();
      const { error } = await client.from("app_users").select("id").limit(1);
      if (error) {
        const safeError = databaseError(error, "Unable to connect to the hospital database");
        throw safeError;
      }

      const username = process.env.BOOTSTRAP_ADMIN_USERNAME;
      const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
      if (username || password) {
        if (!username || !username.trim() || !password || password.length < 12) {
          throw new Error("Set both bootstrap administrator variables, use a non-empty username, and use a password of at least 12 characters");
        }
      }

      const { data: administrators, error: administratorError } = await client
        .from("app_users")
        .select("id")
        .eq("role", "Admin")
        .limit(1);
      if (administratorError) {
        throw databaseError(administratorError, "Unable to check for an existing administrator");
      }

      if (!administrators || administrators.length === 0) {
        if (!username || !password) {
          if (isProductionEnvironment()) {
            throw new Error("No administrator exists; configure both bootstrap administrator variables");
          }
          return;
        }
        const existingUser = await findUserByUsername(username.trim());
        if (existingUser) {
          throw new Error("Bootstrap username already exists and is not an administrator");
        }
        throw new Error("Unsigned administrator bootstrap is disabled; use the approved one-time staging bootstrap procedure");
      }
    })().catch(error => {
      initialization = null;
      throw error;
    });
  }
  return initialization;
}

const auth = asyncRoute(async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Authentication required" });
  }

  let payload;
  try {
    payload = jwt.verify(header.slice(7), jwtSecret());
  } catch (_) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }

  const user = await rowByApiId("app_users", payload.id);
  if (!user || !user.active) return res.status(401).json({ message: "Account unavailable" });

  let doctor = null;
  if (user.doctor_id) doctor = await rowByApiId("doctors", user.doctor_id);
  req.user = {
    id: apiId(user),
    dbId: user.id,
    username: user.username,
    role: user.role,
    doctorId: doctor ? apiId(doctor) : null,
    doctorDbId: user.doctor_id
  };
  return next();
});

function allow(...allowedRoles) {
  return (req, res, next) => {
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ message: "Permission denied" });
    }
    return next();
  };
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T12:00:00");
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function requireFields(values) {
  return values.every(value => typeof value === "string" && value.trim().length > 0);
}

function validMoney(value) {
  return Number.isFinite(Number(value)) && Number(value) >= 0;
}

function validOptionalMoney(value) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return true;
  }
  return (typeof value === "number" || typeof value === "string") && validMoney(value);
}

function optionalMoney(value) {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "")
    ? null
    : Number(value);
}

function medicineInput(body) {
  const { name, category, price, stock, threshold = 10 } = body;
  return requireFields([name, category]) &&
    validMoney(price) && Number.isInteger(Number(stock)) && Number(stock) >= 0 &&
    Number.isInteger(Number(threshold)) && Number(threshold) >= 0;
}

async function callRpc(name, args) {
  const result = await db().rpc(name, args);
  if (result.error) throw databaseError(result.error, "Database operation failed");
  return Array.isArray(result.data) ? result.data[0] : result.data;
}

const signedRpcRoles = {
  create_app_user: ["Admin"],
  set_app_user_status: ["Admin"],
  create_medicine: ["Admin", "Pharmacy Staff"],
  update_medicine: ["Admin", "Pharmacy Staff"],
  adjust_medicine_stock: ["Admin", "Pharmacy Staff"],
  record_medicine_sale: ["Admin", "Pharmacy Staff"]
};

async function callSignedRpc(name, args, user) {
  const allowedRoles = signedRpcRoles[name];
  if (!allowedRoles || !user || !isUuid(user.dbId) || !allowedRoles.includes(user.role)) {
    const error = new Error("Permission denied");
    error.status = 403;
    throw error;
  }
  const secret = process.env.HMS_INVENTORY_HMAC_SECRET;
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("Inventory assertion signing is not configured on this backend");
  }
  const assertion = buildAssertion({
    actorUserId: user.dbId,
    operation: name,
    args,
    secret,
    ttlSeconds: 45
  });
  const client = getSupabaseClient({ "X-HMS-Actor-Assertion": assertion });
  const result = await client.rpc(name, args);
  if (result.error) throw databaseError(result.error, "Database operation failed");
  return Array.isArray(result.data) ? result.data[0] : result.data;
}

async function countRows(table, configure) {
  let query = db().from(table).select("id", { count: "exact", head: true });
  if (configure) query = configure(query);
  const result = await query;
  if (result.error) throw databaseError(result.error, `Unable to count ${table}`);
  return result.count || 0;
}

function pgConflict(error, message) {
  if (error && error.code === "23505") {
    const conflict = new Error(message);
    conflict.status = 409;
    conflict.code = error.code;
    return conflict;
  }
  return error;
}

const loginRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (req, res) => res.status(429).json({
    message: "Too many login attempts. Please try again in 15 minutes."
  })
});

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/index.html", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

app.get("/api/health", (req, res) => {
  res.json({ status: "OK", hospital: "Maryam Medical Hospital", message: "Backend API is running" });
});

app.post("/api/auth/login", loginRateLimit, asyncRoute(async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = req.body.password;
  if (!username || typeof password !== "string" || !password) {
    return res.status(400).json({ message: "Username and password required" });
  }
  const user = await findUserByUsername(username);
  if (!user || !user.active || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ message: "Incorrect login credentials" });
  }
  const token = jwt.sign({ id: apiId(user) }, jwtSecret(), { expiresIn: "8h" });
  return res.json({ token, user: publicUser(user) });
}));

app.get("/api/auth/me", auth, (req, res) => {
  res.json({
    user: {
      id: req.user.id,
      username: req.user.username,
      role: req.user.role,
      doctorId: req.user.doctorId
    }
  });
});

app.get("/api/dashboard", auth, allow(...roles), asyncRoute(async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const [totalPatients, totalDoctors, todayCount, totalAppointments, totalMedicines, activeMedicines, salesRows, totalInvoices, todayRows] = await Promise.all([
    req.user.role === "Doctor"
      ? assignedPatientIds(req.user.doctorDbId).then(patientIds => patientIds.length)
      : countRows("patients"),
    countRows("doctors", query => query.eq("active", true)),
    countRows("appointments", query => query.eq("appointment_date", today)),
    countRows("appointments"),
    countRows("medicines", query => query.eq("active", true)),
    fetchRows("medicines", "*", query => query.eq("active", true)),
    fetchRows("sales", "amount"),
    countRows("invoices"),
    req.user.role === "Pharmacy Staff"
      ? Promise.resolve([])
      : fetchRows(
        "appointments",
        "*, patients(id,legacy_id,name), doctors(id,legacy_id,name,specialization)",
        query => {
          let filtered = query.eq("appointment_date", today);
          if (req.user.role === "Doctor") {
            filtered = filtered.eq("doctor_id", req.user.doctorDbId || "00000000-0000-0000-0000-000000000000");
          }
          return filtered;
        }
      )
  ]);
  const lowStock = activeMedicines.filter(item => item.stock <= item.low_stock_threshold);
  res.json({
    hospital: "Maryam Medical Hospital",
    role: req.user.role,
    totalPatients,
    totalDoctors,
    todayAppointments: todayCount,
    totalAppointments,
    totalMedicines,
    lowStock: lowStock.length,
    totalSales: salesRows.reduce((sum, item) => sum + Number(item.amount), 0),
    totalInvoices,
    todayAppointmentsList: req.user.role === "Pharmacy Staff" ? [] : todayRows.map(mapAppointment)
  });
}));

app.get("/api/permissions", auth, allow("Admin"), (req, res) => res.json(permissions));

app.get("/api/doctors", auth, allow("Admin", "Doctor", "Receptionist"), asyncRoute(async (req, res) => {
  const rows = await fetchRows("doctors", "*", query =>
    req.user.role === "Admin" ? query : query.eq("active", true)
  );
  res.json(rows.map(mapDoctor));
}));

app.post("/api/doctors", auth, allow("Admin"), asyncRoute(async (req, res) => {
  const { name, specialization, fee } = req.body;
  if (!requireFields([name, specialization]) || !validOptionalMoney(fee)) {
    return res.status(400).json({ message: "Name and specialization are required; fee must be non-negative when provided" });
  }
  const doctor = await insertRow("doctors", {
    legacy_id: await newDoctorLegacyId(),
    name: name.trim(),
    specialization: specialization.trim(),
    start_time: "09:00",
    end_time: "16:00",
    consultation_fee: optionalMoney(fee),
    daily_capacity: 50,
    active: true
  }, "Unable to create doctor");
  return res.status(201).json(mapDoctor(doctor));
}));

app.put("/api/doctors/:id", auth, allow("Admin"), asyncRoute(async (req, res) => {
  const doctor = await rowByApiId("doctors", req.params.id);
  if (!doctor) return res.status(404).json({ message: "Doctor not found" });
  const { name, specialization, fee, active } = req.body;
  if (name !== undefined && !requireFields([name])) return res.status(400).json({ message: "Doctor name is required" });
  if (specialization !== undefined && !requireFields([specialization])) return res.status(400).json({ message: "Specialization is required" });
  if (!validOptionalMoney(fee)) return res.status(400).json({ message: "Consultation fee must be non-negative when provided" });
  if (active !== undefined && typeof active !== "boolean") {
    return res.status(400).json({ message: "Active must be true or false" });
  }

  const updates = {
    updated_at: new Date().toISOString(),
    ...(name === undefined ? {} : { name: name.trim() }),
    ...(specialization === undefined ? {} : { specialization: specialization.trim() }),
    ...(fee === undefined ? {} : { consultation_fee: optionalMoney(fee) }),
    ...(active === undefined ? {} : { active })
  };
  const result = await db().from("doctors").update(updates).eq("id", doctor.id).select("*").single();
  return res.json(mapDoctor(unwrap(result, "Unable to update doctor")));
}));

app.get("/api/patients", auth, allow("Admin", "Doctor", "Receptionist", "Pharmacy Staff"), asyncRoute(async (req, res) => {
  const search = String(req.query.search || "").toLowerCase();
  const pharmacyView = req.user.role === "Pharmacy Staff";
  let patients;
  if (req.user.role === "Doctor") {
    const patientIds = await assignedPatientIds(req.user.doctorDbId);
    patients = [];
    for (let offset = 0; offset < patientIds.length; offset += 500) {
      const batch = patientIds.slice(offset, offset + 500);
      patients.push(...await fetchRows("patients", undefined, query => query.in("id", batch)));
    }
  } else {
    patients = await fetchRows("patients", pharmacyView ? "id,legacy_id,name" : undefined);
  }
  if (search) {
    patients = patients.filter(patient =>
      patient.name.toLowerCase().includes(search) ||
      (patient.phone || "").includes(search) ||
      apiId(patient).toLowerCase().includes(search)
    );
  }
  if (!patients.length) return res.json([]);
  if (pharmacyView) {
    return res.json(patients.map(patient => ({ id: apiId(patient), name: patient.name })));
  }
  const ids = patients.map(patient => patient.id);
  const notes = await fetchRows("medical_notes", "*", query => query.in("patient_id", ids));
  const grouped = new Map();
  for (const note of notes) {
    const list = grouped.get(note.patient_id) || [];
    list.push({ note: note.note, doctor: note.actor_username, date: note.created_at });
    grouped.set(note.patient_id, list);
  }
  res.json(patients.map(patient => mapPatient(patient, grouped.get(patient.id) || [])));
}));

app.post("/api/patients", auth, allow("Admin", "Receptionist"), asyncRoute(async (req, res) => {
  const { name, phone, gender, dob = "", address = "" } = req.body;
  if (!requireFields([name, phone, gender]) || !["Male", "Female", "Other"].includes(gender)) {
    return res.status(400).json({ message: "Valid name, phone and gender are required" });
  }
  if (phone.trim().length < 7 || phone.trim().length > 20) {
    return res.status(400).json({ message: "Phone number must be between 7 and 20 characters" });
  }
  if (dob && !validDate(dob)) return res.status(400).json({ message: "Date of birth is invalid" });
  const patient = await insertRow("patients", {
    legacy_id: newLegacyId("P"),
    name: name.trim(),
    phone: phone.trim(),
    gender,
    date_of_birth: dob || null,
    address: String(address).trim()
  }, "Unable to register patient", "A patient with this phone number already exists");
  return res.status(201).json(mapPatient(patient, []));
}));

app.put("/api/patients/:id", auth, allow("Admin", "Receptionist"), asyncRoute(async (req, res) => {
  const patient = await rowByApiId("patients", req.params.id);
  if (!patient) return res.status(404).json({ message: "Patient not found" });
  const { name, phone, gender, dob, address } = req.body;
  if (name !== undefined && !requireFields([name])) return res.status(400).json({ message: "Patient name is required" });
  if (phone !== undefined && (!requireFields([phone]) || phone.trim().length < 7 || phone.trim().length > 20)) {
    return res.status(400).json({ message: "Valid phone number required" });
  }
  if (gender !== undefined && !["Male", "Female", "Other"].includes(gender)) return res.status(400).json({ message: "Invalid gender" });
  if (dob !== undefined && dob && !validDate(dob)) return res.status(400).json({ message: "Date of birth is invalid" });

  const updates = {
    updated_at: new Date().toISOString(),
    ...(name === undefined ? {} : { name: name.trim() }),
    ...(phone === undefined ? {} : { phone: phone.trim() }),
    ...(gender === undefined ? {} : { gender }),
    ...(dob === undefined ? {} : { date_of_birth: dob || null }),
    ...(address === undefined ? {} : { address: String(address).trim() })
  };
  const result = await db().from("patients").update(updates).eq("id", patient.id).select("*").single();
  if (result.error && result.error.code === "23505") {
    throw databaseError(result.error, "A patient with this phone number already exists", 409);
  }
  const updated = unwrap(result, "Unable to update patient");
  return res.json(await getPatient(updated));
}));

app.post("/api/patients/:id/history", auth, allow("Admin", "Doctor", "Receptionist"), asyncRoute(async (req, res) => {
  const patient = await rowByApiId("patients", req.params.id);
  if (!patient) return res.status(404).json({ message: "Patient not found" });
  if (
    req.user.role === "Doctor" &&
    !await patientAssignedToDoctor(patient.id, req.user.doctorDbId)
  ) {
    return res.status(403).json({ message: "Doctors can only access assigned patients" });
  }
  if (!requireFields([req.body.note])) return res.status(400).json({ message: "Medical note required" });
  await insertRow("medical_notes", {
    patient_id: patient.id,
    note: req.body.note.trim(),
    actor_user_id: req.user.dbId,
    actor_username: req.user.username
  }, "Unable to save medical note");
  return res.json(await getPatient(patient));
}));

async function appointmentRows(user, date) {
  return fetchRows(
    "appointments",
    "*, patients(id,legacy_id,name), doctors(id,legacy_id,name,specialization)",
    query => {
      let filtered = query;
      if (user.role === "Doctor") filtered = filtered.eq("doctor_id", user.doctorDbId || "00000000-0000-0000-0000-000000000000");
      if (date) filtered = filtered.eq("appointment_date", date);
      return filtered;
    }
  );
}

app.get("/api/appointments", auth, allow("Admin", "Doctor", "Receptionist"), asyncRoute(async (req, res) => {
  const rows = await appointmentRows(req.user);
  res.json(rows.map(mapAppointment));
}));

app.get("/api/tokens", auth, allow("Admin", "Doctor", "Receptionist"), asyncRoute(async (req, res) => {
  const rows = await appointmentRows(req.user, req.query.date);
  res.json(rows.map(mapAppointment));
}));

app.post("/api/appointments", auth, allow("Admin", "Receptionist"), asyncRoute(async (req, res) => {
  const { patientId, doctorId, date } = req.body;
  if (!validDate(date) || date < new Date().toISOString().slice(0, 10)) {
    return res.status(400).json({ message: "Valid patient, active doctor and date required" });
  }
  const [patient, doctor] = await Promise.all([
    rowByApiId("patients", patientId),
    rowByApiId("doctors", doctorId)
  ]);
  if (!patient || !doctor || !doctor.active) {
    return res.status(400).json({ message: "Valid patient, active doctor and date required" });
  }
  const created = await callRpc("book_appointment", {
    p_patient_id: patient.id,
    p_doctor_id: doctor.id,
    p_date: date,
    p_legacy_id: newLegacyId("A")
  });
  const appointment = await appointmentByUuid(created.id);
  return res.status(201).json({
    message: appointment.autoRescheduled
      ? `Requested date unavailable. Appointment rescheduled to ${appointment.date}.`
      : `Appointment booked successfully for ${appointment.date}.`,
    appointment
  });
}));

async function updateAppointmentStatus(req, res, status) {
  const appointment = await rowByApiId("appointments", req.params.id);
  if (!appointment) return res.status(404).json({ message: "Appointment not found" });
  if (status === "Cancelled" && !["Scheduled", "Booked"].includes(appointment.status)) {
    return res.status(400).json({ message: "Only booked appointments can be cancelled" });
  }
  if (status === "Completed" && req.user.role === "Doctor" && appointment.doctor_id !== req.user.doctorDbId) {
    return res.status(403).json({ message: "Doctors can only complete their own appointments" });
  }
  const updated = await callRpc("change_appointment_status", {
    p_appointment_id: appointment.id,
    p_status: status,
    p_doctor_id: status === "Completed" && req.user.role === "Doctor" ? req.user.doctorDbId : null
  });
  return res.json(await appointmentByUuid(updated.id));
}

app.patch("/api/appointments/:id/cancel", auth, allow("Admin", "Receptionist"), asyncRoute(async (req, res) => {
  return updateAppointmentStatus(req, res, "Cancelled");
}));

app.patch("/api/appointments/:id/complete", auth, allow("Admin", "Doctor"), asyncRoute(async (req, res) => {
  return updateAppointmentStatus(req, res, "Completed");
}));

app.get("/api/medicines", auth, allow("Admin", "Pharmacy Staff"), asyncRoute(async (req, res) => {
  const rows = await fetchRows("medicines", "*", query => query.eq("active", true));
  res.json(rows.map(mapMedicine));
}));

app.post("/api/medicines", auth, allow("Admin", "Pharmacy Staff"), asyncRoute(async (req, res) => {
  if (!medicineInput(req.body)) return res.status(400).json({ message: "Valid medicine name, category, price, stock and threshold are required" });
  const medicine = await callSignedRpc("create_medicine", {
    p_legacy_id: newLegacyId("M"),
    p_name: req.body.name.trim(),
    p_category: req.body.category.trim(),
    p_price: Number(req.body.price),
    p_stock: Number(req.body.stock),
    p_low_stock_threshold: Number(req.body.threshold === undefined ? 10 : req.body.threshold),
    p_actor_user_id: req.user.dbId
  }, req.user);
  return res.status(201).json(mapMedicine(medicine));
}));

app.put("/api/medicines/:id", auth, allow("Admin", "Pharmacy Staff"), asyncRoute(async (req, res) => {
  const current = await rowByApiId("medicines", req.params.id);
  if (!current) return res.status(404).json({ message: "Medicine not found" });
  if (!medicineInput({
    name: req.body.name === undefined ? current.name : req.body.name,
    category: req.body.category === undefined ? current.category : req.body.category,
    price: req.body.price === undefined ? current.price : req.body.price,
    stock: req.body.stock === undefined ? current.stock : req.body.stock,
    threshold: req.body.threshold === undefined ? current.low_stock_threshold : req.body.threshold
  })) return res.status(400).json({ message: "Valid medicine details required" });
  const updates = {
    ...(req.body.name === undefined ? {} : { name: req.body.name.trim() }),
    ...(req.body.category === undefined ? {} : { category: req.body.category.trim() }),
    ...(req.body.price === undefined ? {} : { price: Number(req.body.price) }),
    ...(req.body.stock === undefined ? {} : { stock: Number(req.body.stock) }),
    ...(req.body.threshold === undefined ? {} : { low_stock_threshold: Number(req.body.threshold) })
  };
  const medicine = await callSignedRpc("update_medicine", {
    p_medicine_id: current.id,
    p_updates: updates,
    p_actor_user_id: req.user.dbId
  }, req.user);
  return res.json(mapMedicine(medicine));
}));

app.patch("/api/medicines/:id/stock", auth, allow("Admin", "Pharmacy Staff"), asyncRoute(async (req, res) => {
  const medicine = await rowByApiId("medicines", req.params.id);
  const quantity = Number(req.body.quantity);
  if (!medicine) return res.status(404).json({ message: "Medicine not found" });
  if (!Number.isInteger(quantity) || quantity < 0) return res.status(400).json({ message: "Invalid stock quantity" });
  const updated = await callSignedRpc("update_medicine", {
    p_medicine_id: medicine.id,
    p_updates: { stock: quantity },
    p_actor_user_id: req.user.dbId
  }, req.user);
  return res.json(mapMedicine(updated));
}));

app.get("/api/inventory", auth, allow("Admin", "Pharmacy Staff"), asyncRoute(async (req, res) => {
  const rows = await fetchRows("medicines", "*", query => query.eq("active", true));
  res.json(rows.map(mapMedicine));
}));

app.post("/api/inventory/adjustments", auth, allow("Admin", "Pharmacy Staff"), asyncRoute(async (req, res) => {
  const medicineId = await rowByApiId("medicines", req.body.medicineId);
  const quantity = Number(req.body.quantity);
  if (!medicineId || !medicineId.active) return res.status(404).json({ message: "Medicine not found" });
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ message: "Adjustment quantity must be a positive whole number" });
  }
  const updated = await callSignedRpc("adjust_medicine_stock", {
    p_medicine_id: medicineId.id,
    p_quantity: quantity,
    p_actor_user_id: req.user.dbId
  }, req.user);
  return res.status(201).json({ medicine: mapMedicine(updated), added: quantity });
}));

app.get("/api/sales", auth, allow("Admin", "Pharmacy Staff"), asyncRoute(async (req, res) => {
  const rows = await fetchRows(
    "sales",
    "*, patients(id,legacy_id,name), medicines(id,legacy_id,name), appointments(id,legacy_id), invoices(id,legacy_id)",
    query => query.order("sale_date", { ascending: true })
  );
  res.json(rows.map(mapSale));
}));

app.post("/api/sales", auth, allow("Admin", "Pharmacy Staff"), asyncRoute(async (req, res) => {
  const { patientId, medicineId, quantity, appointmentId = null } = req.body;
  const qty = Number(quantity);
  const [patient, medicine] = await Promise.all([
    rowByApiId("patients", patientId),
    rowByApiId("medicines", medicineId)
  ]);
  if (!patient || !medicine || !medicine.active || !Number.isInteger(qty) || qty <= 0) {
    return res.status(400).json({ message: "Valid patient, medicine and positive quantity required" });
  }
  let appointment = null;
  if (appointmentId) {
    appointment = await rowByApiId("appointments", appointmentId);
    if (!appointment || appointment.patient_id !== patient.id || appointment.status !== "Completed") {
      return res.status(400).json({ message: "Select a completed appointment for this patient" });
    }
  }
  const sale = await callSignedRpc("record_medicine_sale", {
    p_patient_id: patient.id,
    p_medicine_id: medicine.id,
    p_quantity: qty,
    p_appointment_id: appointment ? appointment.id : null,
    p_legacy_id: newLegacyId("S"),
    p_actor_user_id: req.user.dbId
  }, req.user);
  return res.status(201).json(await saleByUuid(sale.id));
}));

app.get("/api/invoices", auth, allow("Admin", "Receptionist"), asyncRoute(async (req, res) => {
  const rows = await invoicesWithItems(query => query.order("invoice_date", { ascending: true }));
  res.json(rows);
}));

app.post("/api/invoices", auth, allow("Admin", "Receptionist"), asyncRoute(async (req, res) => {
  const appointment = await rowByApiId("appointments", req.body.appointmentId);
  if (!appointment) return res.status(404).json({ message: "Appointment not found" });
  if (appointment.status !== "Completed") {
    return res.status(400).json({ message: "Only completed appointments can be invoiced" });
  }
  if (appointment.consultation_fee == null) {
    return res.status(409).json({ message: "Consultation fee is not configured; invoice cannot be finalized" });
  }
  const existingRows = await invoicesWithItems(query => query.eq("appointment_id", appointment.id));
  if (existingRows.length) {
    return res.status(409).json({ message: "Invoice already exists", invoice: existingRows[0] });
  }
  try {
    await callRpc("create_appointment_invoice", {
      p_appointment_id: appointment.id,
      p_legacy_id: newLegacyId("I")
    });
  } catch (error) {
    if (error.rpcMessage === "INVOICE_ALREADY_EXISTS") {
      const invoices = await invoicesWithItems(query => query.eq("appointment_id", appointment.id));
      if (invoices.length) return res.status(409).json({ message: "Invoice already exists", invoice: invoices[0] });
    }
    throw error;
  }
  const invoices = await invoicesWithItems(query => query.eq("appointment_id", appointment.id));
  if (!invoices.length) throw new Error("Invoice creation did not return a saved invoice");
  return res.status(201).json(invoices[0]);
}));

app.get("/api/users", auth, allow("Admin"), asyncRoute(async (req, res) => {
  const users = await fetchRows("app_users");
  res.json(users.map(publicUser));
}));

app.post("/api/users", auth, allow("Admin"), asyncRoute(async (req, res) => {
  const { username, password, role, doctorId } = req.body;
  if (!requireFields([username, password]) || password.length < 8 || !roles.includes(role)) {
    return res.status(400).json({ message: "Valid username, password (8+ characters) and role required" });
  }
  const normalizedUsername = username.trim();
  if (await findUserByUsername(normalizedUsername)) {
    return res.status(409).json({ message: "Username already exists" });
  }
  let doctor = null;
  if (role === "Doctor") {
    doctor = await rowByApiId("doctors", doctorId);
    if (!doctor || !doctor.active) return res.status(400).json({ message: "Select a valid active doctor" });
  }
  try {
    const user = await callSignedRpc("create_app_user", {
      p_legacy_id: newLegacyId("U"),
      p_username: normalizedUsername,
      p_password_hash: await bcrypt.hash(password, 10),
      p_role: role,
      p_doctor_id: doctor ? doctor.id : null
    }, req.user);
    return res.status(201).json(publicUser(user));
  } catch (error) {
    throw pgConflict(error, "Username already exists");
  }
}));

app.patch("/api/users/:id/status", auth, allow("Admin"), asyncRoute(async (req, res) => {
  const user = await rowByApiId("app_users", req.params.id);
  if (!user) return res.status(404).json({ message: "User not found" });
  if (user.id === req.user.dbId) return res.status(400).json({ message: "You cannot deactivate your own account" });
  if (typeof req.body.active !== "boolean") return res.status(400).json({ message: "Active must be true or false" });
  const updated = await callSignedRpc("set_app_user_status", {
    p_target_user_id: user.id,
    p_active: req.body.active
  }, req.user);
  return res.json({
    id: updated.id,
    username: updated.username,
    role: updated.role,
    active: updated.active
  });
}));

app.get("/api/reports", auth, allow("Admin"), asyncRoute(async (req, res) => {
  const from = req.query.from || "";
  const to = req.query.to || "";
  if ((from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to)) {
    return res.status(400).json({ message: "Valid report date range required" });
  }
  const range = (column, query) => {
    let filtered = query;
    if (from) filtered = filtered.gte(column, column === "appointment_date" ? from : `${from}T00:00:00.000Z`);
    if (to) filtered = filtered.lte(column, column === "appointment_date" ? to : `${to}T23:59:59.999Z`);
    return filtered;
  };
  const [appointments, invoices, sales, patients, lowStock] = await Promise.all([
    fetchRows("appointments", "*", query => range("appointment_date", query)),
    fetchRows("invoices", "*", query => range("invoice_date", query)),
    fetchRows("sales", "*", query => range("sale_date", query)),
    countRows("patients"),
    fetchRows("medicines", "*", query => query.eq("active", true))
  ]);
  res.json({
    from: from || null,
    to: to || null,
    appointmentCount: appointments.length,
    completedAppointments: appointments.filter(item => item.status === "Completed").length,
    cancelledAppointments: appointments.filter(item => item.status === "Cancelled").length,
    patientCount: patients,
    medicineSales: sales.reduce((sum, item) => sum + Number(item.amount), 0),
    invoiceTotal: invoices.reduce((sum, item) => sum + Number(item.total), 0),
    lowStock: lowStock.filter(item => item.stock <= item.low_stock_threshold).map(mapMedicine)
  });
}));

app.use("/api", (req, res) => res.status(404).json({ message: "API endpoint not found" }));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = Number(error.status) || (error.type === "entity.parse.failed" ? 400 : 500);
  if (status >= 500) {
    const code = error.code ? ` (${String(error.code).slice(0, 32)})` : "";
    console.error("Request failed: internal error" + code);
  }
  return res.status(status).json({
    message: status === 400 && error.type === "entity.parse.failed"
      ? "Invalid JSON request body"
      : status >= 500 ? "Internal server error" : error.message
  });
});

module.exports = { app, initialize };
