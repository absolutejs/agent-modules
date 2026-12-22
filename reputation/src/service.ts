import type {
  AgentReputationServiceOptions,
  AgentReputationEvidence,
  AgentReputationAssessment,
  ReputationTarget,
  ReputationReview,
  StoredAgentReputationEvidence,
  ReputationDecision,
} from "./types";
import {
  recordAgentReputationCall,
  watchAgentReputationCalls,
} from "./healthLog";
import { isDeepStrictEqual } from "node:util";
export class AgentReputationError extends Error {}
export function check(v: unknown): asserts v {
  if (!v)
    throw new AgentReputationError(
      "Invalid or unauthorized reputation evidence",
    );
}
export function text(v: unknown) {
  check(
    typeof v === "string" &&
      v.trim() === v &&
      !!v &&
      v.length <= 256 &&
      v.isWellFormed() &&
      !/[\x00-\x1f]/.test(v),
  );
}
export function instant(v: string) {
  const n = Date.parse(v);
  check(Number.isSafeInteger(n) && new Date(n).toISOString() === v);
  return n;
}
const copy = structuredClone;
export function targetOf({
  tenantId,
  subject,
  descriptorDigest,
  version,
  scope,
}: ReputationTarget) {
  for (const v of [tenantId, subject, version, scope, descriptorDigest])
    text(v);
  check(/^sha256:[a-f0-9]{64}$/.test(descriptorDigest));
  return { tenantId, subject, descriptorDigest, version, scope };
}
function validate(c: AgentReputationEvidence) {
  const t = targetOf(c);
  const {
    confidence,
    evidenceId,
    eventId,
    source,
    expiresAt,
    issuedAt,
    issuer,
    kind,
    receiptDigest,
    value,
  } = c;
  for (const v of [issuer, source, eventId, evidenceId, receiptDigest, kind])
    text(v);
  check(
    isDeepStrictEqual(c, {
      ...t,
      confidence,
      evidenceId,
      eventId,
      source,
      expiresAt,
      issuedAt,
      issuer,
      kind,
      receiptDigest,
      value,
    }),
  );
  check(
    /^sha256:[a-f0-9]{64}$/.test(receiptDigest) &&
      Number.isFinite(value) &&
      Math.abs(value) <= 1 &&
      Number.isFinite(confidence) &&
      confidence > 0 &&
      confidence <= 1 &&
      instant(expiresAt) > instant(issuedAt),
  );
}
function reviewed(r: ReputationReview) {
  text(r.operator);
  text(r.reason);
  text(r.evidence);
}
export function createAgentReputation(options: AgentReputationServiceOptions) {
  const {
    now = Date.now,
    tenantId,
    authorize,
    verifyEvidence,
    halfLifeMs = 7776000000,
    priorStrength: prior = 2,
    maxEvidencePerIssuer: cap = 20,
    maxAgeMs,
  } = options;
  text(tenantId);
  check(
    typeof verifyEvidence === "function" &&
      typeof authorize === "function" &&
      [maxAgeMs, halfLifeMs, cap].every(
        (x) => Number.isSafeInteger(x) && x > 0,
      ) &&
      cap <= 1000 &&
      Number.isFinite(prior) &&
      prior >= 0.1 &&
      prior <= 1e6,
  );
  const weights = options.issuerWeights
    ? new Map(Object.entries(options.issuerWeights))
    : undefined;
  for (const [id, w] of weights ?? []) {
    text(id);
    check(Number.isFinite(w) && w >= 0 && w <= 1);
  }
  const store = watchAgentReputationCalls("store", options.store, {
    prefix: "store.",
  });
  const time = () => {
    const n = now();
    check(Number.isSafeInteger(n) && n >= 0);
    return n;
  };
  const fresh = (c: AgentReputationEvidence, n: number) =>
    instant(c.issuedAt) <= n &&
    n - instant(c.issuedAt) < maxAgeMs &&
    instant(c.expiresAt) > n;
  async function verify(c: AgentReputationEvidence) {
    try {
      return (
        (await recordAgentReputationCall("verifier", "verify-evidence", () =>
          verifyEvidence(copy(c)),
        )) === true
      );
    } catch {
      throw new AgentReputationError("Reputation verifier unavailable");
    }
  }
  async function permit(p: Parameters<typeof authorize>[0]) {
    check(
      p.target.tenantId === tenantId && (await authorize(copy(p))) === true,
    );
  }
  async function add(
    raw: AgentReputationEvidence,
    approval?: ReputationReview,
  ) {
    const c = copy(raw),
      review = copy(approval);
    validate(c);
    if (review) reviewed(review);
    await permit({
      action: review ? "import" : "record",
      target: targetOf(c),
      claim: c,
      review,
    });
    if (!(await verify(c)))
      throw new AgentReputationError(
        "Evidence could not be cryptographically verified",
      );
    const n = time();
    check(fresh(c, n));
    const at = new Date(n).toISOString();
    const inserted = await store.put({
      claim: c,
      status: "active",
      recordedAt: at,
      history: review ? [{ ...review, action: "import", at }] : [],
    });
    if (!inserted) {
      const old = await store.get(tenantId, c.evidenceId);
      check(old && isDeepStrictEqual(old.claim, c));
    }
    return inserted;
  }
  async function decide(
    action: Exclude<ReputationDecision["action"], "import">,
    id: string,
    approval: ReputationReview,
  ) {
    text(id);
    const review = copy(approval);
    reviewed(review);
    const row = await store.get(tenantId, id);
    check(row && row.claim.evidenceId === id);
    const c = row.claim,
      revision = row.history.length;
    validate(c);
    check(revision < 100);
    await permit({ action, target: targetOf(c), claim: c, review, revision });
    if (action === "restore") {
      check(row.status !== "active" && (await verify(c)) && fresh(c, time()));
      row.status = "active";
    } else {
      check(
        row.status !== "revoked" &&
          (action === "revoke" || row.status === "active"),
      );
      row.status = action === "revoke" ? "revoked" : "disputed";
    }
    row.history.push({ ...review, at: new Date(time()).toISOString(), action });
    check(await store.update(row, revision));
  }
  async function assess(
    input: Omit<ReputationTarget, "tenantId">,
  ): Promise<AgentReputationAssessment> {
    const target = targetOf({ ...input, tenantId });
    await permit({ target, action: "assess" });
    const rows = await store.list(target);
    check(rows.length <= 10000);
    const live: AgentReputationEvidence[] = [];
    for (const row of rows) {
      const c = row.claim;
      validate(c);
      check(isDeepStrictEqual(targetOf(c), target));
      check(["active", "revoked", "disputed"].includes(row.status));
      if (row.status === "active" && fresh(c, time()) && (await verify(c)))
        live.push(c);
    }
    // A concurrent dispute, revocation or new rating invalidates the assessment.
    const order = (
      a: StoredAgentReputationEvidence,
      b: StoredAgentReputationEvidence,
    ) =>
      a.claim.evidenceId < b.claim.evidenceId
        ? -1
        : a.claim.evidenceId > b.claim.evidenceId
          ? 1
          : 0;
    check(
      isDeepStrictEqual(
        rows.sort(order),
        (await store.list(target)).sort(order),
      ),
    );
    const n = time(),
      counts = new Map<string, number>();
    let positiveWeight = 0,
      negativeWeight = 0,
      evidenceCount = 0;
    for (const c of live.sort(
      (a, b) => instant(b.issuedAt) - instant(a.issuedAt),
    )) {
      const count = counts.get(c.issuer) ?? 0;
      if (!fresh(c, n) || count >= cap) continue;
      const w =
        (weights ? (weights.get(c.issuer) ?? 0) : 1) *
        c.confidence *
        2 ** (-(n - instant(c.issuedAt)) / halfLifeMs);
      if (!w) continue;
      counts.set(c.issuer, count + 1);
      evidenceCount++;
      positiveWeight += Math.max(0, c.value) * w;
      negativeWeight += Math.max(0, -c.value) * w;
    }
    const total = prior + positiveWeight + negativeWeight;
    return {
      ...target,
      observations: rows.length,
      positiveWeight,
      negativeWeight,
      confidence: 1 - prior / total,
      evidenceCount,
      issuerCount: counts.size,
      generatedAt: new Date(n).toISOString(),
      score: 100 * ((prior / 2 + positiveWeight) / total),
    };
  }
  return {
    assess,
    record: (c: AgentReputationEvidence) => add(c),
    importReviewed: (c: AgentReputationEvidence, r: ReputationReview) => {
      check(r);
      return add(c, r);
    },
    revoke: (id: string, r: ReputationReview) => decide("revoke", id, r),
    dispute: (id: string, r: ReputationReview) => decide("dispute", id, r),
    restore: (id: string, r: ReputationReview) => decide("restore", id, r),
  };
}
