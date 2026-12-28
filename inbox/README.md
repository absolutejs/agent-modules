# @absolutejs/agent-inbox

Deliver authenticated events and scheduled work to an agent. A successful Runtime handoff means the exact run was accepted. Check Runtime for the final outcome.

## Migrating from 0.4 to 0.5

1. Stop intake, timers and all workers. Back up the database and verify the migration journal. Review every old subscription, schedule, source and owner. Resolve pending and leased work against provider and Runtime evidence offline. Never requeue an unknown send.
2. Install `agentInboxPostgresSchemaSql()` in a fresh schema (`agent_inbox_v5`). The Agent migration runner installs this separately and preserves historical checksums. Keep the original tables read-only. Verify the tenant in each legacy message against the trigger owner. After review, execute `agentInboxQuarantineSql()` and check the count of distinct tenant, source and event identities. This blocks legacy IDs across streams. Default stores refuse access while the default old messages table exists without this step. Pass legacy and new schema names explicitly for custom deployments and enforce the same gate before opening traffic. Require a new upstream identity namespace if history is missing.
3. Re-register only approved triggers with distinct immutable IDs, explicit streams for subscriptions and future schedule times. Retire old payloads under the host retention policy after reconciliation. Never run both versions concurrently.

## Host integration

```ts
const inbox = createAgentInbox({
  mode: "live",
  actor,
  verifyActor,
  authorize,
  verifyReview,
  store: createDrizzleAgentInboxStore(db),
  codec,
  verifiers,
  runtime: createAgentRuntimeInboxHandler(runtime),
});
const webhook = createAgentInboxWebhookHandler(inbox.ingest, {
  source: "orders",
});
await inbox.workOne(workerId);
```

Bind one service to a trusted tenant, user and agent. Verify the actor and authorize each operation, including each destination of tenant-wide ingest. Verify source, tenant, stream, event ID, kind and payload from signed evidence. Never trust unsigned headers. Exact retries return the original IDs. Changed bytes or claims conflict. A transaction commits all matching subscriptions together (maximum 100). Webhooks limit bodies to 1 MiB and reads to ten seconds by default.

Use authenticated encryption bound to codec context, including purpose, target and ID. Store keys separately. The live mode guard rejects plaintext passthrough but cannot prove encryption. Reserve memory storage and synthetic mode for tests. Keep trigger metadata, goals and evidence references free of sensitive content. Schedule templates stay encrypted for reuse. Message bodies are removed on finalization. Run `sweep()` repeatedly until empty on a frequent timer per actor, even when idle, to purge expired content and quarantine expired starts.

Call `tickSchedule()` per due schedule. Missed intervals coalesce to the latest occurrence with its original expiry. Use `expectedRevision` on enable and disable. Disabling cancels queued work and signals active attempts. Re-enabling skips disabled time. Use `cancelMessage(id)` for accepted runs and keep calling `reconcile(id)` for unconfirmed forwarding and uncertain starts. Workers must honor the abort signal. Cancellation is cooperative.

For custom workers omit runtime, pass a handler to `workOne` and require `verifyCompletion` against independent evidence. Automatic retries stop at dispatch. Investigate `review` messages by attempt ID. Confirm completion or verify no effect, including fencing any surviving worker, before authorizing a retry with a fresh approval ID. Supply reason and evidence references to `review`. The host must authenticate the operator, verify evidence and bind the approval in `verifyReview`. Cancel first to close without replay. Runtime reconciliation only looks up the original request.

## Health checks

`@absolutejs/agent-inbox/health` gives checks for `@absolutejs/health` (an
optional peer):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAgentInboxHealthChecks } from "@absolutejs/agent-inbox/health";

const checker = createHealthChecker({
  checks: createAgentInboxHealthChecks(),
});
```

| Check                   | Fails when                                                            |
| ----------------------- | --------------------------------------------------------------------- |
| `agent_inbox_store`     | The inbox store keeps failing, including completion writes.           |
| `agent_inbox_verifiers` | A source's verifier keeps throwing. A forged webhook doesn't count.   |
| `agent_inbox_codec`     | Payloads keep failing to encrypt or decrypt, as when the key changed. |
| `agent_inbox_handlers`  | Degraded. Handlers keep failing the messages delivered to them.       |

`createAgentInbox` records its calls; nothing to wire. Messages carry source
names, methods and counts only, never a tenant, event or payload. Options:
`windowMs` (15 min), `failAfter` (3), `graceMs` (2 min), `exclude`, `describe`,
`group`.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "inbox" };

agentInboxPostgresSchemaSql(tables);
// and `schema: tables` when you create a store
```

The tables are then made in the connection's own schema, as `inbox_…`. A prefix
is at most 16 lowercase letters, digits and underscores.
