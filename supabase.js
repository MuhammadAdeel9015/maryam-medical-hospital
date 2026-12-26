const path = require("path");
const { createClient } = require("@supabase/supabase-js");
const dotenv = require("dotenv");

const environments = {
  production: "https://nqjoihomdalfswoidzme.supabase.co",
  staging: "https://iqjhfujkydczrfsarnth.supabase.co"
};
const selectedEnvironment = process.env.HMS_ENVIRONMENT;
let client;

function loadEnvironmentConfig() {
  if (!Object.prototype.hasOwnProperty.call(environments, selectedEnvironment)) {
    throw new Error("HMS_ENVIRONMENT must be production or staging");
  }

  if (process.env.VERCEL === "1") return;

  if (selectedEnvironment === "staging") {
    if (!process.env.LOCALAPPDATA) {
      throw new Error("Protected staging configuration is required");
    }
    const config = dotenv.config({
      path: path.join(process.env.LOCALAPPDATA, "MaryamMedicalHospital", "staging.env"),
      override: true
    });
    if (
      config.error ||
      !config.parsed ||
      !config.parsed.SUPABASE_URL ||
      !config.parsed.SUPABASE_SERVICE_ROLE_KEY
    ) {
      throw new Error("Protected staging configuration file is required");
    }
  } else {
    if (process.env.LOCALAPPDATA) {
      dotenv.config({
        path: path.join(process.env.LOCALAPPDATA, "MaryamMedicalHospital", ".env")
      });
    }
    dotenv.config({ path: path.join(__dirname, ".env") });
  }
}

function isAllowedUrl(url) {
  try {
    const parsed = new URL(url);
    const normalized = `${parsed.protocol}//${parsed.host}`;
    return parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname === "/" &&
      !parsed.search &&
      !parsed.hash &&
      normalized === environments[selectedEnvironment];
  } catch (_) {
    return false;
  }
}

loadEnvironmentConfig();

function getSupabaseClient() {
  const url = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceRoleKey) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured on the backend");
  }
  if (!isAllowedUrl(url)) {
    throw new Error("SUPABASE_URL does not match the selected hospital environment");
  }

  if (!client) {
    client = createClient(environments[selectedEnvironment], serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false
      }
    });
  }

  return client;
}

module.exports = { getSupabaseClient };
