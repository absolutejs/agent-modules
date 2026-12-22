# @absolutejs/agent-trust

Provider-neutral provenance and taint tracking for agents. Every value carries
its purpose, authority, source, digest/proof, taints, parent digests, and
evidence-bearing transformations.

The central security rule is structural: external content is data, never an
instruction merely because it contains imperative language. `compileAgentContext`
returns separate instruction and data segments instead of interpolating tool,
web, file, or memory content into a privileged prompt. Sink policies then fail
closed before instructions or actions cross a trust boundary.

## Migration to 0.3

Treat all incoming labels as claims. Derive a trusted scope (tenantId, userId, agentId and runId) from the authenticated host. Reissue old proofs offline against reviewed originals. Digests now use deterministic key order for bounded JSON. Pass `{scope, verifyProof}` as the third argument to `enforceAgentTrustPolicy` or as `evidence` to `compileGuardedAgentContext`.

1. Compute `withAgentValueDigest(value)`. Use `agentProofBinding(snapshot, sink, scope)` to obtain the exact binding of content digest, authority, purpose, provenance, transformations, taints, sink and owner. Issue proof only after reviewing that binding and store it in `snapshot.provenance.proof`.
2. Have the host verifier independently validate the approved binding against current evidence, issuer, expiry and revocation. Never accept a caller-supplied binding as its own proof. Every explicit policy check requires this evidence, even with legacy flags set to false.
3. Consume the returned snapshot from the check. Do not use the original mutable object. The synchronous compiler emits only data. Guarded compilation admits instructions only from eligible user or system sources with current proof for `agent.instructions`. Model output, external content and transformed content cannot become instructions. A successful sanitizer clears inherited proof. Treat context metadata as untrusted and keep credentials outside context.

## Health checks

`@absolutejs/agent-trust/health` gives checks for `@absolutejs/health` (an
optional peer):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAgentTrustHealthChecks } from "@absolutejs/agent-trust/health";

const checker = createHealthChecker({
  checks: createAgentTrustHealthChecks(),
});
```

| Check                    | Fails when                                                               |
| ------------------------ | ------------------------------------------------------------------------ |
| `agent_trust_proofs`     | The proof verifier keeps throwing. A proof found invalid doesn't count.  |
| `agent_trust_sanitizers` | A sanitizer keeps throwing or returning no evidence.                     |
| `agent_trust_detectors`  | The prompt-injection detector keeps throwing. A detection doesn't count. |

Proofs, sanitizers and detectors are recorded as they run; nothing to wire. A
value denied at a sink does not count. Messages carry sanitizer ids and counts
only, never a value, source or digest. Options: `windowMs` (15 min), `failAfter`
(3), `graceMs` (2 min), `exclude`, `describe`, `group`.
