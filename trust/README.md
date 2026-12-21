# @absolutejs/agent-trust

Provider-neutral provenance and taint tracking for agents. Every value carries
its purpose, authority, source, digest/proof, taints, parent digests, and
evidence-bearing transformations.

The central security rule is structural: external content is data, never an
instruction merely because it contains imperative language. `compileAgentContext`
returns separate instruction and data segments instead of interpolating tool,
web, file, or memory content into a privileged prompt. Sink policies then fail
closed before instructions or actions cross a trust boundary.

Use `compileGuardedAgentContext` at provider boundaries. It enforces the
instruction policy before compilation; the basic compiler also conservatively
downgrades externally authoritative or tainted values mislabeled as
instructions into the data channel.

Taints propagate through derived model output. A sanitizer may remove named
taints only while recording evidence and a new digest; there is no implicit
"trusted because the model said so" conversion. Proof verification is injected,
so signed discovery descriptors, DSSE, JWTs, or provider KMS can share the same
contract.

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
