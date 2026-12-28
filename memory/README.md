# @absolutejs/agent-memory

Agent Memory stores scoped, provenance-bearing JSON. Retrieved values are
untrusted data. Only the trusted backend constructs actors, configures stores
and holds codec keys. Never expose a store directly to users or agents.

## Live service

```ts
const memory = createAgentMemory({
  mode: "live",
  epoch: "cutover_20261222",
  store: createDrizzleAgentMemoryStore(db),
  verifyActor: verifyCurrentIdentity,
  authorize: checkMemoryPolicy,
  authorizeAdmin: checkOperatorPrivilege,
  authorizeShared: checkProjectMembership,
  validateWrite: verifySourceDigestAndTaints,
  codec: protectedCodec,
  maxTtlMs: 86_400_000,
});
```

Verify the tenant, user, agent, delegation and current run from trusted session
state. The service also checks exact ownership. Omitting either user or agent
from a namespace requires authorizeShared. A scoped run must match the actor.
Listing, erasure, pruning, migration and index sync require authorizeAdmin.
All decisions also require authorize. Only literal true allows access. A list
is an administrative tenant inventory and requires individual read approvals.
Callbacks can run multiple times and should be pure. Return explicit booleans.

Live mode requires a durable store, a verified host actor, validateWrite,
a positive maxTtlMs, a future UTC expiry and a protected codec. Authenticate
the ciphertext against scope, key, ID and version using the supplied context.
The host verifies codec protection and key rotation. The service rejects an
unchanged plaintext value. Only values pass through the codec. Keep sensitive
data out of keys, provenance and other metadata. Validate the source digest,
timestamp, proof, sensitivity and taints against independent evidence.
Use mode "synthetic" for fixtures with createMemoryAgentMemoryStore only.
Use finite JSON, UTC timestamps ending in Z and stable request IDs.

## Migration from 0.2

1. Stop all old writers, index workers and retries. Inventory source owners,
   contributors and expiry from independent records. Back up encrypted data
   under the host retention policy. Keep unverifiable records quarantined.
2. Install agentMemoryPostgresSchemaSql() in a fresh agent_memory_v3 schema
   or generate the equivalent six Drizzle tables. Apply
   agentMemoryQuarantineSql("agent_memory", "agent_memory_v3") before admitting
   traffic to fence surviving legacy request IDs. These helpers leave legacy
   data in place. Retire legacy storage and search under operator review.
3. Choose a new, never-used epoch of 8–64 alphanumerics, underscores or hyphens.
   All workers must agree on epoch and index destination per tenant. Issue
   request IDs as epoch + ":" + a stable operation ID. Never translate an old
   retry into a fresh write. Old cascaded requests cannot be reconstructed.
4. Configure verifyMigration for the offline import. For each approved record
   call memory.migrate({ operator, legacyId, legacyVersion, subjectIds,
   evidence, write }). Independently verify the exact source, active ownership,
   complete subject list including prior authors, remaining retention, provenance
   and evidence. Supply an authorized actor and a deterministic new request ID
   in write. Store the review in the host audit log. Import creates a new ID
   and version one. Never extend expiry. Reconcile counts, drain the fresh
   index, disable migration privileges and switch readers together.
5. For updates supply expectedId and expectedVersion from the last read. Delete
   requires memory.delete(actor, scope, key, { id, version }). A retry must
   match the entire original write including actor, provenance and timestamps.
   Superseded, deleted, expired and erased versions cannot be replayed. Retired
   requests keep tenant and request hash only. Record ID hashes prevent reuse.
   A delete, prune or erasure can invalidate overlapping writes in that tenant.
   Recheck state and authorization before a new operation.
6. Call memory.prune(operator, limit) per tenant. Erase with
   memory.eraseSubject(operator, userId). Erasure removes memories scoped to
   that user and shared records they authored or edited. Verify external
   cleanup before marking an erasure complete. Disable future writes by the
   subject in host policy when required. Pruning and erasure return removed
   and index.pending. Writes return the record and index.pending. A null pending count means the check failed after commit. Verify with sync before closing an erasure.

## Optional search

Provide a stable destination, versioned: true, project, apply and search.
The transactional outbox holds one latest change per record. No values are
stored in the queue. A trusted worker repeatedly calls memory.sync(operator,
limit) and monitors failed and pending. Schedule prune as well, since expired
upserts are withheld until removal. Retry delivery with backoff. The API
bounds a search or apply call to ten seconds. Honor the abort signal.

Project only approved fields, including any scope metadata needed to rank
within a namespace. The receiver must atomically accept increasing versions
per tenant and ID, ignore identical retries and stale deliveries, retain
deletion high-water marks and enforce expiry. Acknowledge only durable writes.
Multiple workers can submit the same change. Index search must return at most
the requested number of unique { id, version, score } hits. Memory rechecks
the scope, current version, read policy and expiry before returning data.
Without an index, search returns recent records in the exact scope.

Run bun test and bash scripts/verifyPostgres.sh for the bounded PostgreSQL
integration test with a local postgres:18-alpine image.

## Health checks

`@absolutejs/agent-memory/health` gives checks for `@absolutejs/health` (an
optional peer):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAgentMemoryHealthChecks } from "@absolutejs/agent-memory/health";

const checker = createHealthChecker({
  checks: createAgentMemoryHealthChecks(),
});
```

| Check                | Fails when                                                            |
| -------------------- | --------------------------------------------------------------------- |
| `agent_memory_store` | The memory store keeps failing. A version conflict doesn't count.     |
| `agent_memory_codec` | Memories keep failing to encrypt or decrypt, as when the key changed. |
| `agent_memory_index` | Degraded. The search index keeps failing.                             |

`createAgentMemory` records its calls; nothing to wire. A refused read or write
does not count. Messages carry method names and counts only, never a scope, key
or value. Options: `windowMs` (15 min), `failAfter` (3), `graceMs` (2 min),
`exclude`, `describe`, `group`.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "memory" };

agentMemoryPostgresSchemaSql(tables);
// and `schema: tables` when you create a store
```

The tables are then made in the connection's own schema, as `memory_…`. A prefix
is at most 16 lowercase letters, digits and underscores.
