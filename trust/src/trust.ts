import type {
  AgentAuthority,
  AgentContentPurpose,
  AgentProvenance,
  AgentTaint,
  AgentTrustSinkPolicy,
  TrustedAgentValue,
  AgentTrustEvidence,
  AgentTrustScope,
} from "./types";
import { recordAgentTrustCall } from "./healthLog";
const unique = <T>(xs: readonly T[]) => [...new Set(xs)];
const copy = structuredClone;
function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error("Invalid agent trust input");
}
const text = (v: unknown) =>
  typeof v === "string" &&
  v.trim().length > 0 &&
  v.length <= 2048 &&
  v.isWellFormed();
function stable(input: unknown) {
  let count = 0;
  function normalize(v: unknown, depth: number): unknown {
    requireValid(depth <= 48 && ++count <= 50000);
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "string") {
      requireValid(v.isWellFormed());
      return v;
    }
    if (typeof v === "number") {
      requireValid(Number.isFinite(v) && !Object.is(v, -0));
      return v;
    }
    requireValid(typeof v === "object");
    const keys = Object.keys(v);
    if (Array.isArray(v)) {
      requireValid(
        v.length === keys.length && keys.every((k, i) => k === String(i)),
      );
      return v.map((x) => normalize(x, depth + 1));
    }
    requireValid(
      Object.getPrototypeOf(v) === Object.prototype &&
        keys.every((k) => k.isWellFormed()),
    );
    return Object.fromEntries(
      keys
        .sort()
        .map((k) => [
          k,
          normalize((v as Record<string, unknown>)[k], depth + 1),
        ]),
    );
  }
  const s = JSON.stringify(normalize(input, 0));
  requireValid(Buffer.byteLength(s) <= 4194304);
  return s;
}
export async function digestAgentValue(value: unknown) {
  return (
    "sha256:" +
    Buffer.from(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(stable(value)),
      ),
    ).toString("hex")
  );
}
const taints = [
  "external",
  "user-controlled",
  "model-generated",
  "unverified",
  "personal",
  "secret",
  "financial",
  "executable",
  "prompt-injection-suspected",
];
function validate(v: TrustedAgentValue) {
  stable(v);
  requireValid(
    ["instruction", "data", "tool-output", "memory", "credential"].includes(
      v.purpose,
    ) &&
      [
        "system",
        "developer",
        "user",
        "delegated",
        "tool",
        "external",
        "model",
      ].includes(v.authority),
  );
  requireValid(
    Array.isArray(v.taints) &&
      v.taints.every((t) => taints.includes(t)) &&
      Array.isArray(v.transformations),
  );
  requireValid(
    text(v.provenance.source) &&
      ["user", "agent", "tool", "web", "file", "memory", "system"].includes(
        v.provenance.sourceType,
      ) &&
      text(v.provenance.retrievedAt) &&
      Number.isFinite(Date.parse(v.provenance.retrievedAt)),
  );
}
export function trustAgentValue<Value>(
  value: Value,
  labels: {
    purpose: AgentContentPurpose;
    authority: AgentAuthority;
    provenance: AgentProvenance;
    taints?: AgentTaint[];
  },
): TrustedAgentValue<Value> {
  const snapshot = copy({
    value,
    purpose: labels.purpose,
    authority: labels.authority,
    provenance: labels.provenance,
    taints: unique(labels.taints ?? []),
    transformations: [],
  });
  validate(snapshot);
  return snapshot;
}
export function deriveAgentValue<Value>(
  value: Value,
  parents: readonly TrustedAgentValue[],
  input: {
    purpose: AgentContentPurpose;
    authority?: AgentAuthority;
    transformation: { id: string; at: string; evidence?: unknown };
    provenance: Omit<AgentProvenance, "parentDigests" | "digest" | "proof">;
  },
): TrustedAgentValue<Value> {
  parents.forEach(validate);
  const provenance: AgentProvenance = copy(input.provenance);
  delete provenance.proof;
  delete provenance.digest;
  provenance.parentDigests = parents.flatMap((p) =>
    p.provenance.digest ? [p.provenance.digest] : [],
  );
  const derived = trustAgentValue(value, {
    purpose: input.purpose,
    authority: "model",
    taints: [...parents.flatMap((p) => p.taints), "model-generated"],
    provenance,
  });
  derived.transformations = copy([
    ...parents.flatMap((p) => p.transformations),
    input.transformation,
  ]);
  validate(derived);
  return derived;
}
export async function withAgentValueDigest<Value>(
  input: TrustedAgentValue<Value>,
) {
  const snapshot = copy(input);
  validate(snapshot);
  const digest = await digestAgentValue(snapshot.value);
  if (snapshot.provenance.digest !== digest) delete snapshot.provenance.proof;
  snapshot.provenance.digest = digest;
  return snapshot;
}
export async function sanitizeAgentValue<Value>(
  input: TrustedAgentValue<Value>,
  sanitizer: {
    id: string;
    removes: AgentTaint[];
    run(
      value: Value,
    ):
      | Promise<{ value: Value; evidence: unknown }>
      | { value: Value; evidence: unknown };
  },
  at = new Date().toISOString(),
) {
  const v = copy(input),
    { id } = sanitizer,
    removes = copy(sanitizer.removes);
  validate(v);
  requireValid(
    text(id) &&
      Number.isFinite(Date.parse(at)) &&
      removes.every((t) => taints.includes(t)),
  );
  const parent = await digestAgentValue(v.value);
  requireValid(!v.provenance.digest || v.provenance.digest === parent);
  try {
    const result = await recordAgentTrustCall(
      "sanitizers",
      id,
      () => sanitizer.run(copy(v.value)),
      (r) => r.evidence != null,
    );
    requireValid(result.evidence != null);
    v.value = copy(result.value);
    v.transformations.push({ id, at, evidence: copy(result.evidence) });
    v.taints = v.taints.filter(
      (t) =>
        ["model-generated", "external"].includes(t) || !removes.includes(t),
    );
    delete v.provenance.proof;
    v.provenance.parentDigests = unique([
      ...(v.provenance.parentDigests ?? []),
      parent,
    ]);
    return await withAgentValueDigest(v);
  } catch {
    throw Error("Sanitizer failed or missing evidence");
  }
}
export async function agentProofBinding(
  value: TrustedAgentValue,
  sink: string,
  scope: AgentTrustScope,
) {
  const v = copy(value),
    owner = copy(scope);
  validate(v);
  requireValid(
    text(sink) &&
      text(owner.tenantId) &&
      text(owner.agentId) &&
      text(owner.userId) &&
      text(owner.runId),
  );
  delete v.provenance.proof;
  const digest = await digestAgentValue(v.value);
  if (v.provenance.digest !== digest)
    throw Error("A matching provenance digest is required");
  const { value: _, ...labels } = v;
  return {
    scope: owner,
    sink,
    digest,
    binding: await digestAgentValue({ version: 1, scope: owner, sink, labels }),
  };
}
export async function enforceAgentTrustPolicy<Value>(
  input: TrustedAgentValue<Value>,
  policy: AgentTrustSinkPolicy,
  evidence: AgentTrustEvidence,
): Promise<TrustedAgentValue<Value>> {
  const v = copy(input),
    p = copy(policy);
  validate(v);
  requireValid(
    Array.isArray(p.allowedPurposes) &&
      (!p.allowedAuthorities || Array.isArray(p.allowedAuthorities)) &&
      (!p.deniedTaints || Array.isArray(p.deniedTaints)),
  );
  if (!p.allowedPurposes.includes(v.purpose))
    throw Error("Purpose " + v.purpose + " denied");
  if (p.allowedAuthorities && !p.allowedAuthorities.includes(v.authority))
    throw Error("Authority " + v.authority + " denied");
  if (v.taints.some((t) => p.deniedTaints?.includes(t)))
    throw Error("Taint denied");
  if (
    v.purpose === "instruction" &&
    (!["system", "developer", "user", "delegated"].includes(v.authority) ||
      !["system", "user"].includes(v.provenance.sourceType) ||
      v.transformations.length ||
      v.provenance.parentDigests?.length ||
      v.taints.some((t) =>
        [
          "external",
          "model-generated",
          "unverified",
          "prompt-injection-suspected",
          "executable",
          "secret",
        ].includes(t),
      ))
  )
    throw Error("Instruction provenance denied");
  const verify = evidence?.verifyProof;
  const binding = await agentProofBinding(v, p.sink, evidence?.scope);
  requireValid(v.provenance.proof != null && typeof verify === "function");
  try {
    const accepted = await recordAgentTrustCall("proofs", "verify", () =>
      verify({ ...binding, proof: copy(v.provenance.proof) }),
    );
    if (accepted !== true) throw Error();
  } catch {
    throw Error("Verified provenance required");
  }
  return v;
}
function policy(p: AgentTrustSinkPolicy) {
  Object.freeze(p.allowedAuthorities ?? []);
  Object.freeze(p.allowedPurposes);
  Object.freeze(p.deniedTaints ?? []);
  return Object.freeze({
    ...p,
    requireDigest: true,
    requireVerifiedProof: true,
  });
}
export const AGENT_INSTRUCTION_POLICY = policy({
  sink: "agent.instructions",
  allowedPurposes: ["instruction"],
  allowedAuthorities: ["system", "developer", "user", "delegated"],
  deniedTaints: [
    "external",
    "unverified",
    "model-generated",
    "prompt-injection-suspected",
    "executable",
    "secret",
  ],
});
export const AGENT_ACTION_POLICY = policy({
  sink: "agent.actions",
  allowedPurposes: ["data", "tool-output", "memory"],
  deniedTaints: ["secret", "prompt-injection-suspected", "executable"],
});
