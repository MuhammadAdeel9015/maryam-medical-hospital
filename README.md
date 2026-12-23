# Maryam Medical Hospital

CDN-based React 18 frontend with an Express REST API. The frontend continues to use the existing API and username/password JWT login. The backend stores application data in the configured Supabase PostgreSQL project; it does not use Supabase Auth.

## Local setup

1. Install dependencies with `npm install`.
2. Set `HMS_ENVIRONMENT` explicitly to `production` or `staging`; startup fails if it is missing or invalid. Production reads `%LOCALAPPDATA%\MaryamMedicalHospital\.env` and then the project `.env`. Staging requires `LOCALAPPDATA` and reads only `%LOCALAPPDATA%\MaryamMedicalHospital\staging.env` on Windows; that file must contain `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`, and it overrides process values. Staging must use `https://iqjhfujkydczrfsarnth.supabase.co`; production remains restricted to its existing project URL. The backend rejects a URL that does not match the explicitly selected environment and never falls back between them.
3. Keep environment files private; `.env` is excluded by `.gitignore`. Store `SUPABASE_SERVICE_ROLE_KEY` only in protected backend configuration, never in frontend code or source control. Keep the application `JWT_SECRET` separate from Supabase credentials. Existing process environment variables take precedence in production; the protected staging file takes precedence for staging. `CORS_ALLOWED_ORIGINS` is a comma-separated list of exact origins for a cross-origin frontend; same-origin hosting needs no entry. Local HTTP origins on `localhost`, `127.0.0.1`, and `[::1]` are allowed in non-production only.
4. Review and apply database migrations only after reviewing their exact plan and target. Do not run `supabase/rpc.sql` as a blanket migration: it contains unrelated procedures and schema changes that must be checked against the target database first.
5. Set `BOOTSTRAP_ADMIN_USERNAME` and `BOOTSTRAP_ADMIN_PASSWORD` only when intentionally creating a staging or production bootstrap account. Use synthetic staging credentials; the backend may create the account during initialization. The password must be at least 12 characters.
6. Run `npm start` and open <http://localhost:5000/>. The API health check is at <http://localhost:5000/api/health>.

The application does not create development users, demo patients, or medicines. Use only synthetic records in staging. Provision any required non-admin staff accounts through the Admin user-management API after the first administrator can sign in.

## Vercel configuration

The Express handler is `api/index.js`; local development uses `server.js`. Set `HMS_ENVIRONMENT` explicitly for each Vercel deployment. Production must use `HMS_ENVIRONMENT=production`; staging must use `HMS_ENVIRONMENT=staging` and the staging-only `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Set `JWT_SECRET`, `BOOTSTRAP_ADMIN_USERNAME`, and `BOOTSTRAP_ADMIN_PASSWORD` independently in the corresponding protected environment. If the frontend is hosted on a different origin, also set `CORS_ALLOWED_ORIGINS` to its exact HTTPS origin (multiple origins may be comma-separated; do not use `*`). Same-origin Vercel hosting does not require a CORS entry. Also set `NODE_ENV=production` for hosted deployments. Use a unique JWT secret of at least 32 characters and a bootstrap password of at least 12 characters.

The service-role key is used only by the backend and must never be added to frontend code or committed. Apply only migrations reviewed for the target database. `supabase/rpc.sql` contains procedures for other modules and must not be run as a blanket migration without checking its definitions and schema effects against the live project. No deployment or live database test is implied by these instructions.

Medicine creation, edits, absolute stock changes, restocks, and sales use service-role-only `SECURITY INVOKER` RPCs so each application stock change and its movement are in one database transaction. Sales stock deduction remains in the `sales_stock_trigger`. The backend passes the authenticated application user's database ID; the service-role credential remains trusted, so any other process holding it can still issue direct table writes that bypass the application movement path.

Login allows five failed attempts per client IP in a 15-minute window; successful logins do not count. The default limiter store is in-memory and per server instance, so it is a temporary per-instance control rather than a shared limit across Vercel instances or restarts. Helmet applies standard security headers; Content Security Policy is intentionally disabled to preserve the existing inline React/Babel frontend and CDN loading.
