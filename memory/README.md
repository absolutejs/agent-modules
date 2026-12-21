# @absolutejs/agent-memory

Durable, provider-neutral memory for agents with tenant/user/agent/run scopes,
mandatory provenance digests, taint-compatible metadata, per-operation policy,
expiration, deletion, subject erasure, optimistic versions, and idempotent writes.

Values pass through an injected codec so production deployments can use KMS or
envelope encryption. Retrieval indexes are adapters: pgvector, a vector service,
or custom search can rank IDs without becoming the source of record. Retrieved
records remain labeled memory data; this package never promotes them to trusted
instructions. Use `validateWrite` with `@absolutejs/agent-trust` to reject poisoned
or inappropriately sensitive memories before persistence.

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
