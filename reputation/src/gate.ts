import type {
  AgentReputationAssessment,
  ReputationTarget,
  ReputationReview,
} from "./types";
import { check, instant, targetOf, text } from "./service";
import { isDeepStrictEqual } from "node:util";
export type ReputationRequest = ReputationTarget & {
  installationId: string;
  operation: "execute" | "compensate";
};
export type ReputationException = ReputationReview & {
  request: ReputationRequest;
  issuedAt: string;
  expiresAt: string;
};
export function validateAssessment(a: AgentReputationAssessment) {
  targetOf(a);
  instant(a.generatedAt);
  check(
    [a.score, a.confidence, a.negativeWeight, a.positiveWeight].every(
      (n) => Number.isFinite(n) && n >= 0,
    ) &&
      a.score <= 100 &&
      a.confidence <= 1,
  );
  check(
    [a.issuerCount, a.evidenceCount, a.observations].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) &&
      a.issuerCount <= a.evidenceCount &&
      a.evidenceCount <= a.observations,
  );
}
export function createReputationGate(options: {
  minimumScore: number;
  minimumConfidence: number;
  minimumIssuers: number;
  minimumEvidence: number;
  maxAssessmentAgeMs: number;
  assess: (t: ReputationTarget) => Promise<AgentReputationAssessment>;
  now?: () => number;
  exceptions?: {
    maxDurationMs: number;
    lookup: (r: ReputationRequest) => Promise<ReputationException | undefined>;
    verify: (e: ReputationException) => Promise<boolean>;
  };
}) {
  const {
    minimumScore: s,
    minimumConfidence: c,
    minimumIssuers: i,
    minimumEvidence: e,
    maxAssessmentAgeMs: max,
    assess,
    now = Date.now,
  } = options;
  const exceptions = options.exceptions && { ...options.exceptions };
  check(
    [i, e, max, exceptions?.maxDurationMs ?? 1].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) &&
      Number.isFinite(s) &&
      s >= 0 &&
      s <= 100 &&
      Number.isFinite(c) &&
      c >= 0 &&
      c <= 1 &&
      typeof assess === "function",
  );
  return async (input: ReputationRequest) => {
    try {
      const request = structuredClone(input),
        t = targetOf(request);
      text(request.installationId);
      check(["execute", "compensate"].includes(request.operation));
      async function read() {
        const a = structuredClone(await assess({ ...t }));
        validateAssessment(a);
        const n = now(),
          age = n - instant(a.generatedAt);
        check(
          Number.isSafeInteger(n) &&
            isDeepStrictEqual(targetOf(a), t) &&
            age >= 0 &&
            age < max,
        );
        return a;
      }
      const a = await read();
      if (a.observations)
        return (
          a.score >= s &&
          a.confidence >= c &&
          a.issuerCount >= i &&
          a.evidenceCount >= e
        );
      if (!exceptions) return false;
      const x = structuredClone(await exceptions.lookup({ ...request }));
      check(x && isDeepStrictEqual(x.request, request));
      text(x.reason);
      text(x.evidence);
      text(x.operator);
      const start = instant(x.issuedAt),
        end = instant(x.expiresAt);
      check(
        end > start &&
          end - start <= exceptions.maxDurationMs &&
          (await exceptions.verify(structuredClone(x))) === true,
      );
      if ((await read()).observations) return false;
      const n = now();
      return Number.isSafeInteger(n) && n >= start && n < end;
    } catch {
      return false;
    }
  };
}
