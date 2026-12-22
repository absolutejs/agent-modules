import { limit, deadline, readJson } from "./bounded";
import type { SignedAgentDiscoveryDocument } from "./types";
import { validateAgentDocument } from "./validation";
import { recordAgentDiscoveryRequest } from "./healthAnswers";

export type DiscoveryFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export const fetchAgentDocument = async ({
  url,
  fetch: fetcher,
  maxBytes = 256 * 1024,
  timeoutMs = 10_000,
}: {
  url: string;
  fetch: DiscoveryFetch;
  maxBytes?: number;
  timeoutMs?: number;
}): Promise<SignedAgentDiscoveryDocument> => {
  const target = new URL(url);
  if (target.protocol !== "https:" || target.username || target.password)
    throw new Error("Agent discovery requires HTTPS without credentials");
  /* Recorded for `@absolutejs/agent-discovery/health`: unreachable hosts
   * and 5xx count; what a remote agent publishes is its own business. */
  limit(maxBytes, 262144);
  const parsed = await deadline(timeoutMs, async (signal) => {
    const response = await recordAgentDiscoveryRequest(
      "fetch",
      "fetch",
      () =>
        fetcher(target, {
          headers: { accept: "application/json" },
          redirect: "error",
          signal,
        }),
      false,
    ).catch(() => {
      throw Error("Discovery fetch unavailable");
    });
    return readJson(response, maxBytes, signal);
  });
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("Agent discovery envelope is invalid");
  const signed = parsed as Partial<SignedAgentDiscoveryDocument>;
  if (
    typeof signed.document !== "object" ||
    signed.document === null ||
    !Array.isArray(signed.signatures) ||
    signed.signatures.length === 0
  )
    throw new Error("Agent discovery envelope is invalid");
  if (signed.document.id !== url) throw Error("Unexpected discovery identity");
  const errors = validateAgentDocument(signed.document);
  if (errors.length > 0) throw Error("Invalid discovery document");
  for (const signature of signed.signatures) {
    if (
      !signature ||
      typeof signature.algorithm !== "string" ||
      typeof signature.keyId !== "string" ||
      typeof signature.createdAt !== "string" ||
      typeof signature.digest !== "string" ||
      typeof signature.value !== "string"
    )
      throw new Error("Agent discovery signature is invalid");
  }
  return signed as SignedAgentDiscoveryDocument;
};
