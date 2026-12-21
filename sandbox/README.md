# @absolutejs/agent-sandbox

Deny-by-default capability sandboxing for agent actions. Grants are scoped to
one durable run and one signed agent identity, expire, carry per-capability use
limits, and are verified through an issuer-agnostic callback.

HTTP access is restricted by origin, method, path, body/response size, and
credential binding. Each broker alias is bound to an exact header or process
input name; transport-controlled headers and process-loader variables remain
denied even if requested. Filesystem access uses boundary-safe absolute roots. Process
access uses exact executable allowlists, argument prefixes, working roots,
timeouts, and output limits. Credentials are resolved inside adapters and never
returned to the agent.

The broker persists an operation before executing it. Repeating the same
`grantId + requestId` returns the recorded result instead of repeating the
external action. Use the Postgres store in production or the memory store in
tests. The built-in fetch adapter rejects redirects so an allowed origin cannot
bounce an agent to an ungranted destination.

An adapter failure is deliberately left locked for reconciliation: the remote
system may have accepted the effect before the error reached the broker, so an
automatic retry would risk duplication. Filesystem adapters must resolve
symlinks/real paths before access; process adapters must enforce the grant's
timeout and output ceilings at the operating-system boundary.

## Health checks

`@absolutejs/agent-sandbox/health` gives checks for `@absolutejs/health` (an
optional peer):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAgentSandboxHealthChecks } from "@absolutejs/agent-sandbox/health";

const checker = createHealthChecker({
  checks: createAgentSandboxHealthChecks(),
});
```

| Check                       | Fails when                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| `agent_sandbox_store`       | The operation store keeps failing, or completions keep losing their lease.                            |
| `agent_sandbox_grants`      | `verifyGrant` keeps throwing. A grant found invalid doesn't count.                                    |
| `agent_sandbox_credentials` | `resolveCredential` keeps failing.                                                                    |
| `agent_sandbox_adapters`    | Degraded. An adapter keeps failing its actions. A refused redirect or oversized answer doesn't count. |

`createAgentSandbox` records its calls; nothing to wire. Use limits and an
action already running do not count. Messages carry action kinds, methods and
counts only, never a grant, URL or credential. Options: `windowMs` (15 min),
`failAfter` (3), `graceMs` (2 min), `exclude`, `describe`, `group`.
