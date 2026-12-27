# Staging security implementation notes

## Supabase JS request-header compatibility

The repository lockfile pins:
- `@supabase/supabase-js` 2.50.0
- `@supabase/postgrest-js` 1.19.4

The PostgREST JS v1 API documentation for this dependency line does not expose
`PostgrestBuilder.setHeader()`. Do not write `db().rpc(...).setHeader(...)`.

For a future signed RPC request, construct a request-scoped Supabase client
using the existing URL and service-role key with
`global: { headers: { "X-HMS-Actor-Assertion": assertion } }`.
Do not mutate headers on the shared singleton: concurrent requests could
otherwise receive another actor's assertion. Keep the existing shared client
for ordinary reads and unsigned RPCs.

## Assertion contract

The backend assertion payload is canonical JSON with exactly these fields:
- `v`: protocol version 1
- `kid`: signing key identifier
- `sub`: authenticated `app_users.id` UUID from the verified server-side session
- `op`: exact PostgreSQL RPC name
- `args_hash`: lowercase hex SHA-256 of canonical JSON for the exact RPC args
- `jti`: unique UUID nonce
- `iat`, `exp`: integer Unix seconds; default TTL 60 seconds, hard maximum 120

The signature is HMAC-SHA256 over the base64url-encoded canonical payload.
The signing key must be at least 32 UTF-8 bytes. No signing key is generated,
stored, or provisioned by this implementation commit.

## Integration gate

Do not connect the helper to application RPCs until the staging SQL verifier
and Node canonicalization have matching test vectors, the signed-header request
path is covered by a test, and the one-time nonce transaction semantics are
verified. In particular:
- The sales AFTER INSERT trigger remains the sole stock deduction mechanism.
- The sale RPC must not independently decrement stock or create a second Sale movement.
- Do not revoke service-role table writes until every affected API write path has
  a tested replacement.
- No migration is applied by this repository change.
