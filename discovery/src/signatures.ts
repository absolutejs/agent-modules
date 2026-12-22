import { canonicalBytes, sha256 } from "./canonical";
import type {
  AgentDiscoveryDocument,
  DiscoverySignature,
  DiscoverySigner,
  DiscoveryVerifier,
  SignedAgentDiscoveryDocument,
  VerificationResult,
} from "./types";
import { validateAgentDocument, validDate, validText } from "./validation";
import { recordAgentDiscoveryCall } from "./healthLog";

const encode = (value: Uint8Array) => Buffer.from(value).toString("base64url");
const decode = (value: string) =>
  new Uint8Array(Buffer.from(value, "base64url"));

const signaturePayload = (
  document: AgentDiscoveryDocument,
  signature: Omit<DiscoverySignature, "value">,
) => canonicalBytes({ document, signature });

export const signAgentDocument = async (
  document: AgentDiscoveryDocument,
  signer: DiscoverySigner,
  options: { createdAt?: string; expiresAt?: string } = {},
): Promise<SignedAgentDiscoveryDocument> => {
  document = structuredClone(document);
  const errors = validateAgentDocument(document);
  if (errors.length)
    throw new Error(`Invalid agent discovery document: ${errors.join(", ")}`);
  const unsigned: Omit<DiscoverySignature, "value"> = {
    algorithm: signer.algorithm,
    keyId: signer.keyId,
    createdAt: options.createdAt ?? new Date().toISOString(),
    ...(options.expiresAt !== undefined
      ? { expiresAt: options.expiresAt }
      : {}),
    digest: await sha256(document),
  };
  if (!validSignature(unsigned, Date.now()))
    throw Error("Invalid signing metadata");
  return {
    document,
    signatures: [
      {
        ...unsigned,
        value: encode(await signer.sign(signaturePayload(document, unsigned))),
      },
    ],
  };
};

export const addAgentSignature = async (
  signed: SignedAgentDiscoveryDocument,
  signer: DiscoverySigner,
): Promise<SignedAgentDiscoveryDocument> => {
  signed = structuredClone(signed);
  const next = await signAgentDocument(signed.document, signer);
  return {
    document: signed.document,
    signatures: [...signed.signatures, ...next.signatures],
  };
};

export const verifyAgentDocument = async (
  signed: SignedAgentDiscoveryDocument,
  verifier: DiscoveryVerifier,
  now = Date.now(),
): Promise<VerificationResult> => {
  signed = structuredClone(signed);
  const errors = [...validateAgentDocument(signed.document, now)];
  const validKeyIds: string[] = [];
  if (!Array.isArray(signed.signatures) || signed.signatures.length > 16)
    throw Error("Invalid signatures");
  const digest = await sha256(signed.document);
  for (const signature of signed.signatures) {
    if (
      !validSignature(signature, now) ||
      !validText(signature.value) ||
      !/^[A-Za-z0-9_-]+$/.test(signature.value) ||
      validKeyIds.includes(signature.keyId)
    ) {
      errors.push("Invalid signature metadata");
      continue;
    }
    if (signature.digest !== digest) {
      errors.push(`digest mismatch for ${signature.keyId}`);
      continue;
    }
    if (signature.expiresAt && Date.parse(signature.expiresAt) <= now) {
      errors.push(`signature expired for ${signature.keyId}`);
      continue;
    }
    const { value, ...unsigned } = signature;
    /* Recorded for `@absolutejs/agent-discovery/health`: a verifier that
     * throws failed; one that answers false decided. */
    const valid = await recordAgentDiscoveryCall("verifier", "verify", () =>
      verifier.verify({
        algorithm: signature.algorithm,
        keyId: signature.keyId,
        payload: signaturePayload(signed.document, unsigned),
        signature: decode(value),
      }),
    );
    if (valid === true) validKeyIds.push(signature.keyId);
    else errors.push(`invalid signature for ${signature.keyId}`);
  }
  if (!signed.signatures.length) errors.push("document is unsigned");
  return {
    ok: errors.length === 0 && validKeyIds.length > 0,
    validKeyIds,
    errors,
  };
};

function validSignature(s: Omit<DiscoverySignature, "value">, now: number) {
  return (
    validText(s.keyId) &&
    validText(s.algorithm) &&
    validDate(s.createdAt) &&
    Date.parse(s.createdAt) <= now &&
    (s.expiresAt === undefined ||
      (validDate(s.expiresAt) && Date.parse(s.expiresAt) > now))
  );
}
