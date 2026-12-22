import { AGENT_INSTRUCTION_POLICY, enforceAgentTrustPolicy } from "./trust";
import type {
  AgentTrustEvidence,
  AgentTrustSinkPolicy,
  TrustedAgentValue,
} from "./types";
import { recordAgentTrustCall } from "./healthLog";

export type AgentContextSegment = {
  channel: "instructions" | "data";
  content: string;
  metadata: {
    authority: string;
    source: string;
    digest?: string;
    taints: string[];
  };
};

function segment(
  v: TrustedAgentValue,
  instruction: boolean,
): AgentContextSegment {
  if (v.purpose === "credential" || v.taints.includes("secret"))
    throw Error("Sensitive context denied");
  return {
    channel: instruction ? "instructions" : "data",
    content: typeof v.value === "string" ? v.value : JSON.stringify(v.value),
    metadata: {
      authority: v.authority,
      source: v.provenance.source,
      digest: v.provenance.digest,
      taints: [...v.taints],
    },
  };
}
/** No live proof is available to a synchronous compiler. */
export const compileAgentContext = (values: readonly TrustedAgentValue[]) =>
  structuredClone(values).map((v) => segment(v, false));
export async function compileGuardedAgentContext({
  values,
  instructionPolicy = AGENT_INSTRUCTION_POLICY,
  dataPolicy,
  evidence,
}: {
  values: readonly TrustedAgentValue[];
  instructionPolicy?: AgentTrustSinkPolicy;
  dataPolicy?: AgentTrustSinkPolicy;
  evidence: AgentTrustEvidence;
}) {
  const snapshot = structuredClone({ values, instructionPolicy, dataPolicy });
  const host = {
    scope: structuredClone(evidence.scope),
    verifyProof: evidence.verifyProof,
  };
  const segments: AgentContextSegment[] = [];
  for (const v of snapshot.values) {
    const instruction = v.purpose === "instruction";
    if (instruction) {
      await enforceAgentTrustPolicy(
        v,
        { ...snapshot.instructionPolicy, sink: AGENT_INSTRUCTION_POLICY.sink },
        host,
      );
    } else if (snapshot.dataPolicy)
      await enforceAgentTrustPolicy(v, snapshot.dataPolicy, host);
    segments.push(segment(v, instruction));
  }
  return segments;
}
export async function detectPromptInjection<Value>(
  input: TrustedAgentValue<Value>,
  detector: (value: Value) => boolean | Promise<boolean>,
) {
  const snapshot = structuredClone(input);
  try {
    const detected = await recordAgentTrustCall("detectors", "detect", () =>
      detector(structuredClone(snapshot.value)),
    );
    if (typeof detected !== "boolean") throw Error();
    if (detected) {
      delete snapshot.provenance.proof;
      if (!snapshot.taints.includes("prompt-injection-suspected"))
        snapshot.taints.push("prompt-injection-suspected");
    }
    return snapshot;
  } catch {
    throw Error("Agent detector unavailable");
  }
}
