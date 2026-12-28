# @absolutejs/agent-reputation

## Migration to 0.5

Pause writers. Archive the existing tables read-only. Apply agentReputationPostgresSchemaSql() for the raw store or agentReputationDrizzleSchemaSql() for the public Drizzle table. Both use new v5 tables. Use only one ledger for a given deployment. Include agentReputationDrizzleSchema in Drizzle migrations and check generated SQL retains the old tables.

Reconstruct each event from independent source evidence offline. Verify tenant, subject, version, descriptorDigest, scope, source, eventId, receiptDigest, issuer, evidenceId, kind, value (-1 through 1), confidence (positive through 1), issuedAt and expiresAt. Use SHA-256 prefixed with sha256: in lowercase and UTC timestamps from toISOString(). Preserve existing disputes and revocations outside the active ledger until reviewed. Never copy verified flags. Use importReviewed(claim, {operator, reason, evidence}) after review. Compare counts and scores before cutover. Keep unavailable history ineligible for new-adapter exceptions.

```ts
const reputation = createAgentReputation({
  tenantId: session.tenantId,
  store: createDrizzleAgentReputationStore({ db }),
  authorize: checkCurrentAccessAndReview,
  verifyEvidence: verifySourceAndCurrentIssuer,
  maxAgeMs: 86400000,
});
const gate = createReputationGate({
  assess: reputation.assess,
  minimumScore: 60,
  minimumConfidence: 0.3,
  minimumEvidence: 3,
  minimumIssuers: 2,
  maxAssessmentAgeMs: 10000,
});
```

Import the Drizzle store from @absolutejs/agent-reputation/drizzle. Bind host checks to every supplied field and current revocation state. Keep direct store access private. record returns false on exact replay and rejects changed claims or duplicate events or receipts. dispute, revoke and restore take an evidence ID and an operator review. Each assessment rechecks active claims and uses a neutral prior, time decay and per-issuer caps. A verifier outage should throw. The service rejects more than 10,000 matching observations. Use memory only in tests.

Pass gate as reputation to the installed Execution handler. An optional exceptions policy must supply maxDurationMs, lookup and verify. Independently verify the adapter is newly registered, the exact request, operator, reason, evidence and validity interval, and check revocation. Exceptions apply only with zero observations. Credentials are portable snapshots for display. Validate their issuer and intended target independently. Never grant dispatch permission from a snapshot or score.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "reputation" };

agentReputationPostgresSchemaSql(tables);
// and `schema: tables` when you create a store
```

The tables are then made in the connection's own schema, as `reputation_…`. A prefix
is at most 16 lowercase letters, digits and underscores.
