import { test, expect } from "bun:test";
import {
  createAgentReputation,
  createMemoryAgentReputationStore,
  createReputationGate,
  createAgentReputationCredential,
  verifyAgentReputationCredential,
  agentReputationPostgresSchemaSql,
} from "../src";
import { claim, target, review, service, options } from "./fixtures";
const memory = createMemoryAgentReputationStore;
test("one event and receipt per subject even across issuers", async () => {
  const store = memory(),
    r = service(store);
  expect(await r.record(claim)).toBe(true);
  expect(await r.record(claim)).toBe(false);
  for (const other of [
    { issuer: "b" },
    { evidenceId: "2", issuer: "b", receiptDigest: target.descriptorDigest },
    { evidenceId: "3", eventId: "3" },
  ])
    await expect(r.record({ ...claim, ...other })).rejects.toThrow();
  expect(await r.assess(target)).toMatchObject({
    issuerCount: 1,
    evidenceCount: 1,
  });
  expect(
    await createAgentReputation({ ...options, store, tenantId: "b" }).record({
      ...claim,
      tenantId: "b",
    }),
  ).toBe(true);
});
test("reauthorizes and excludes expired or withdrawn observations", async () => {
  let ok = true,
    n = Date.now();
  const r = createAgentReputation({
    ...options,
    store: memory(),
    verifyEvidence: () => ok,
    now: () => n,
  });
  await r.record(claim);
  ok = false;
  expect((await r.assess(target)).score).toBe(50);
  ok = true;
  n += 600000;
  expect((await r.assess(target)).evidenceCount).toBe(0);
});
test("only reviewed restore counts", async () => {
  const store = memory(),
    r = service(store);
  await r.importReviewed(claim, review);
  await r.dispute("1", review);
  expect((await r.assess(target)).evidenceCount).toBe(0);
  await r.restore("1", review);
  await r.revoke("1", review);
  expect(await r.record(claim)).toBe(false);
  expect((await r.assess(target)).evidenceCount).toBe(0);
  expect((await store.get("a", "1"))?.history).toHaveLength(4);
});
test("no malformed evidence or cross tenant writes", async () => {
  const r = service(memory());
  for (const p of [
    { expiresAt: "oops" },
    { confidence: NaN },
    { tenantId: "b" },
    { issuedAt: claim.expiresAt },
    { value: 2 },
  ])
    await expect(r.record({ ...claim, ...p })).rejects.toThrow();
  expect(() => agentReputationPostgresSchemaSql("a;b")).toThrow();
});
test("issuer caps, weights, decay and descriptor isolation", async () => {
  const r = createAgentReputation({
    ...options,
    store: memory(),
    maxEvidencePerIssuer: 1,
    issuerWeights: { alice: 0.5 },
    halfLifeMs: 100000,
  });
  await r.record(claim);
  await r.record({
    ...claim,
    eventId: "2",
    evidenceId: "2",
    receiptDigest: target.descriptorDigest,
  });
  expect((await r.assess({ ...target, version: "2" })).observations).toBe(0);
  expect((await r.assess(target)).positiveWeight).toBeLessThanOrEqual(0.5);
});
test("credentials reject invalid dates and changed context", async () => {
  const c = createAgentReputationCredential({
    issuer: "a",
    assessment: await service(memory()).assess(target),
    validUntil: claim.expiresAt,
  });
  expect(await verifyAgentReputationCredential("", () => c)).toEqual(c);
  for (const patch of [
    { validFrom: "bad" },
    { validUntil: "bad" },
    { "@context": [] },
  ])
    expect(
      await verifyAgentReputationCredential(
        "",
        () => ({ ...c, ...patch }) as typeof c,
      ),
    ).toBeUndefined();
});
test("review is exact, time limited and cannot override observed failures", async () => {
  const r = service(memory()),
    req = { ...target, installationId: "x", operation: "execute" as const },
    start = Date.now();
  let n = start;
  const gate = createReputationGate({
    assess: r.assess,
    minimumScore: 55,
    minimumEvidence: 1,
    minimumIssuers: 1,
    minimumConfidence: 0.1,
    maxAssessmentAgeMs: 60000,
    now: () => n,
    exceptions: {
      maxDurationMs: 1000,
      lookup: async () => ({
        ...review,
        request: req,
        issuedAt: new Date(start).toISOString(),
        expiresAt: new Date(start + 1000).toISOString(),
      }),
      verify: async () => true,
    },
  });
  n += 500;
  expect(await gate(req)).toBe(true);
  expect(await gate({ ...req, operation: "compensate" })).toBe(false);
  n += 500;
  expect(await gate(req)).toBe(false);
  n -= 100;
  await r.record({ ...claim, value: -1 });
  expect(await gate(req)).toBe(false);
  await r.revoke("1", review);
  expect(await gate(req)).toBe(false);
});
