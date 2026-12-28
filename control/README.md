# @absolutejs/agent-control

Authenticated web-standard operator API over `@absolutejs/agency`'s control
plane. It inventories every registered source, activates the durable kill switch
before cleanup, reports partial source failures, restores deliberately, and uses
scoped Reliability grants so operator retries cannot change the requested input.

Agency is a required host peer (`>=0.8.0 <0.9.0`), not a bundled dependency.
The operator surface must inspect and decide against the host's one durable
Agency ledger. This package tests against exactly `0.8.0`; a new Agency minor
requires an explicit compatibility release.

Scopes are `agents:read`, `agents:revoke`, and `agents:restore`. Mutations require
an `operationId`, bounded `reason`, same-origin `Origin` header, and
`X-Agent-Control-Intent: mutate`. Quarantine uncertain mutations after a crash.

`createAgentControlConsoleHandler()` adds a dependency-free authenticated
operator console to the same package. Its snapshot shows agent status, pending
approvals, durable runs and budgets, delegation scope and expiry, memory
metadata, and scope-specific reputation without exposing memory contents or raw
action inputs. Approval decisions require `agents:approve`, same-origin
requests, an explicit mutation-intent header, a reason, and an idempotency key.

```ts
const console = createAgentControlConsoleHandler({
  authorize: verifyOperator,
  authorizeMutation: approveControlMutation,
  data: {
    snapshot: (operator) => loadSafeOperatorSnapshot(operator),
    decideApproval: (decision) => applyAgencyDecision(decision),
  },
});
```

The HTML console uses a per-response Content Security Policy nonce, constructs
all remote data with DOM `textContent`, cannot be framed, stores no cache, and
has no third-party assets. The data adapter keeps it provider-neutral and lets
applications compose `@absolutejs/agency`, `agent-runtime`, `agent-memory`, and
`agent-reputation` without creating hard dependencies.

The PostgreSQL operation store accepts readonly query results, so the same
small Bun SQL adapter can be shared with Agency without copying result rows.

`createAgentPlaygroundHandler()` adds a provider-neutral plan-then-execute UI
and API. Planning is a separate, explicitly effect-free adapter operation. The
server stores the full input and only returns its digest, expires plans quickly,
binds them to the operator, refuses denied or approval-pending plans, and uses
the same leased idempotency store for execution. The browser cannot mutate a
plan between review and execution.

## Health checks

`@absolutejs/agent-control/health` gives checks for `@absolutejs/health` (an
optional peer):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAgentControlHealthChecks } from "@absolutejs/agent-control/health";

const checker = createHealthChecker({
  checks: createAgentControlHealthChecks(),
});
```

| Check                      | Fails when                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `agent_control_operations` | The operation store keeps failing. A key reused for a different request doesn't count; a completion that lost its lease does. |
| `agent_control_console`    | Degraded. The console's `data` keeps failing.                                                                                 |
| `agent_control_playground` | Degraded. The playground's plan store or adapter keeps failing.                                                               |

The control, console and playground handlers record their calls; nothing to
wire. Messages carry method names and counts only, never an agent, operator,
reason or plan. Options: `windowMs` (15 min), `failAfter` (3), `graceMs` (2
min), `exclude`, `describe`, `group`.

## Migrating to 0.8

Drain the old operator API. Review unresolved operation rows, preserve
completed decisions and reject historical keys until they are reconciled.
Legacy stores no longer reclaim expired operations. New handlers require
a verified operator with tenantId and id plus authorizeMutation for live
actions. Bind a trusted Agency control plane to that tenant. Keep simulation
side-effect free. Discard old plans and scope new ones to tenant and operator.

Apply Reliability TOOL_LEDGER_SCHEMA_SQL. Return a durable createPostgresToolLedger
with primary transactions and protected results, plus approval with tenant,
account equal to operator id, a stable businessKey for the exact intent,
single-use authorizationId and expiresAt in Unix milliseconds. Verify the
operation, target and immutable input against authoritative state. Preserve
the business key across new HTTP request IDs, especially for a plan or approval.
A conflict may require reviewing an indeterminate ledger record. Fence the old
worker before confirming its verified response or proving no effect and
issuing fresh authorization. Never use the browser as the authority.

Configure data.decideRun for POST /api/runs/{runId}/cancel and /resolve under
the console base path. Require agents:cancel or agents:resolve respectively.
The host must verify ownership, reason and evidence, recover the exact affected
step and verified result, and reconcile Execution and Billing before reporting
resolution. Use pending while cancellation is outstanding. The console accepts
confirmed_succeeded, confirmed_not_applied, confirmed_compensated and
confirmed_not_compensated. Forward the provided key to downstream systems.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "control" };

agentControlPostgresSchemaSql(tables);
// and `namespace: tables` when you create a store
```

The tables are then made in the connection's own schema, as `control_…`. A prefix
is at most 16 lowercase letters, digits and underscores.
