import { validateAssessment } from "./gate";
import { instant, text } from "./service";
import type {
  AgentReputationAssessment,
  AgentReputationCredential,
} from "./types";
import { recordAgentReputationCall } from "./healthLog";

export const AGENT_REPUTATION_CONTEXT =
  "https://absolutejs.github.io/agents/contexts/reputation/v1.json" as const;

export const createAgentReputationCredential = (input: {
  assessment: AgentReputationAssessment;
  id?: string;
  issuer: string;
  validUntil: string;
}): AgentReputationCredential => ({
  "@context": [
    "https://www.w3.org/ns/credentials/v2",
    AGENT_REPUTATION_CONTEXT,
  ],
  credentialSubject: {
    ...structuredClone(input.assessment),
    id: input.assessment.subject,
  },
  id: input.id ?? `urn:uuid:${crypto.randomUUID()}`,
  issuer: input.issuer,
  type: ["VerifiableCredential", "AgentReputationCredential"],
  validFrom: input.assessment.generatedAt,
  validUntil: input.validUntil,
});

export const secureAgentReputationCredential = async <Secured>(
  credential: AgentReputationCredential,
  secure: (credential: AgentReputationCredential) => Promise<Secured> | Secured,
) =>
  recordAgentReputationCall("credentials", "secure", () =>
    secure(structuredClone(credential)),
  );

export const verifyAgentReputationCredential = async (
  secured: unknown,
  verify: (
    secured: unknown,
  ) =>
    | Promise<AgentReputationCredential | undefined>
    | AgentReputationCredential
    | undefined,
) => {
  // A credential that doesn't verify is a refusal; a verifier that throws fails.
  const credential = await recordAgentReputationCall(
    "credentials",
    "verify",
    () => verify(secured),
  );
  if (!credential) return undefined;
  try {
    const c = structuredClone(credential),
      a = c.credentialSubject;
    text(c.id);
    text(c.issuer);
    validateAssessment(a);
    const n = Date.now();
    if (
      !Array.isArray(c["@context"]) ||
      c["@context"].length !== 2 ||
      c["@context"][0] !== "https://www.w3.org/ns/credentials/v2" ||
      c["@context"][1] !== AGENT_REPUTATION_CONTEXT ||
      !Array.isArray(c.type) ||
      c.type.length !== 2 ||
      c.type[0] !== "VerifiableCredential" ||
      c.type[1] !== "AgentReputationCredential" ||
      a.id !== a.subject ||
      c.validFrom !== a.generatedAt ||
      instant(c.validFrom) > n ||
      instant(c.validUntil) <= n
    )
      return undefined;
    return c;
  } catch {
    return undefined;
  }
};
