// AuthzModule needs the client secret at boot when the service calls others
// (callsServices); unit tests replace ServiceTokenClient (TKT-125).
process.env["OIDC_CLIENT_SECRET"] = "test-client-secret";
// MessagingModule validates this at boot. Port 1 refuses at once, so the
// background connection fails fast instead of reaching a real broker.
process.env["AMQP_URL"] = "amqp://realtime:test@127.0.0.1:1/nexus";
// The delegation guard fails closed on an empty list, so the e2e cases that
// exercise a valid internal call need a caller it will accept.
process.env["ALLOWED_CALLERS"] =
  "nexus-vacations,nexus-mcp,nexus-notifications";
// Lets AuthzModule boot; specs that send an identity replace OIDC_CONFIG with
// createTestOidc() from @nexusofconstructs/authz/testing (TKT-126).
process.env["OIDC_ISSUER"] = "http://auth.test/realms/nexus";
process.env["OIDC_JWKS_URL"] =
  "http://keycloak.test/realms/nexus/protocol/openid-connect/certs";
