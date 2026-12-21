# @absolutejs/agent-runtime

Durable, provider-neutral orchestration for AI agents. This package owns runs,
steps, leases, budgets, checkpoints, timers, cancellation, effects, and handoffs.
It does not choose a model, database driver, queue, or web framework.

Every run pins the exact signed discovery descriptor id, version, and digest that
was selected. A remote agent therefore cannot silently replace its advertised
capabilities during a workflow or handoff.

```ts
const runtime = createAgentRuntime({
  store: createPostgresAgentRuntimeStore({ client: sql }),
  driver: myModelAdapter,
  effects: executionAdapter,
});

await runtime.start({
  actor: { tenantId, userId, agentId, delegationId },
  agent: selectedDiscoveryIdentity,
  goal: "Rebook the delayed flight",
  input,
  budget: { actions: 8, costMicros: 50_000, spendMinor: 30_000 },
});
```

Workers claim due runs with `FOR UPDATE SKIP LOCKED`. Every append checks the
lease, optimistic version, sequence, idempotency key, and budget inside one
transaction. Effects are recorded as requested before execution and require a
stable idempotency key; use `@absolutejs/execution` as the executor for crash-safe
external effects and reconciliation.

PostgreSQL is the durable default. Apply `agentRuntimePostgresSchemaSql()` through
your migrations. Redis is not a run store or work queue.

Memory stores are development and test defaults only.

## Health checks

`@absolutejs/agent-runtime/health` gives checks for `@absolutejs/health` (an
optional peer):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAgentRuntimeHealthChecks } from "@absolutejs/agent-runtime/health";

const checker = createHealthChecker({
  checks: createAgentRuntimeHealthChecks({ store }),
});
```

| Check                   | Fails when                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `agent_runtime_store`   | The run store keeps failing. Missing tables fail at once.                                        |
| `agent_runtime_driver`  | The driver (the model call) keeps failing or timing out.                                         |
| `agent_runtime_effects` | The effect executor keeps failing. A deferred effect doesn't count.                              |
| `agent_runtime_events`  | `onEvent` keeps failing (each failure also fails the step that emitted it).                      |
| `agent_runtime_leases`  | Workers keep losing their lease on runs, so their work is thrown away.                           |
| `agent_runtime_backlog` | With `store`: runs have been due for over `stalledAfterMs` (5 min) and no worker has taken them. |

`createAgentRuntime` records its calls; nothing to wire. A run out of budget
doesn't count. Messages carry dependency, method and effect names and counts
only, never a run's goal, actor or input. Options: `windowMs` (15 min),
`failAfter` (3), `graceMs` (2 min), `exclude`, `describe`, `group`.

While a driver call or an effect is in flight, the runtime renews the run's
lease every `leaseMs / 3`, so a call longer than `leaseMs` no longer lets
another worker claim the run and repeat it.
