import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createAgentReputation,
  createMemoryAgentReputationStore,
  verifyAgentReputationCredential,
} from "../src";
import {
  clearAgentReputationHealthLog,
  createAgentReputationHealthChecks,
  type AgentReputationHealthCheckName,
} from "../src/health";

beforeEach(() => clearAgentReputationHealthLog());
afterEach(() => clearAgentReputationHealthLog());

const evidence = {
  tenantId: "a",
  version: "1",
  descriptorDigest: "sha256:" + "0".repeat(64),
  source: "receipt",
  eventId: "1",
  receiptDigest: "sha256:" + "1".repeat(64),
  expiresAt: new Date(Date.now() + 60000).toISOString(),
  confidence: 1,
  evidenceId: "e-1",
  issuedAt: new Date().toISOString(),
  issuer: "did:web:certifier.example",
  kind: "conformance" as const,
  scope: "calendar.scheduling",
  subject: "https://agents.example/calendar",
  value: 1,
};

const run = async (name: AgentReputationHealthCheckName) => {
  const check = createAgentReputationHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

describe("agent reputation health", () => {
  test("names its three checks, all for the team", () => {
    const checks = createAgentReputationHealthChecks();
    expect(checks.map((check) => check.name)).toEqual([
      "agent_reputation_store",
      "agent_reputation_verifier",
      "agent_reputation_credentials",
    ]);
    expect(checks.every((check) => check.describe?.audience === "team")).toBe(
      true,
    );
  });

  test("recording and assessing record the store and verifier; refusals don't count", async () => {
    const reputation = createAgentReputation({
      tenantId: "a",
      maxAgeMs: 60000,
      authorize: () => true,
      store: Object.freeze(createMemoryAgentReputationStore()),
      verifyEvidence: (item) => item.evidenceId === "e-1",
    });
    await reputation.record(evidence);
    await expect(
      reputation.record({ ...evidence, evidenceId: "e-2" }),
    ).rejects.toThrow("cryptographically verified");
    await reputation.assess(evidence);
    for (const name of [
      "agent_reputation_store",
      "agent_reputation_verifier",
    ] as const)
      expect(await run(name)).toMatchObject({
        observed: { failures: 0 },
        status: "pass",
      });
  });

  test("a store with missing tables fails at once", async () => {
    const reputation = createAgentReputation({
      tenantId: "a",
      maxAgeMs: 60000,
      authorize: () => true,
      verifyEvidence: () => true,
      store: {
        ...createMemoryAgentReputationStore(),
        put: async () => {
          throw Object.assign(new Error("missing"), { code: "42P01" });
        },
      },
    });
    await expect(reputation.record(evidence)).rejects.toThrow();
    expect(await run("agent_reputation_store")).toMatchObject({
      message:
        "The evidence store failed: its tables are missing or out of date",
      status: "fail",
    });
  });

  test("a credential that doesn't verify doesn't count; a verifier that throws does", async () => {
    expect(
      await verifyAgentReputationCredential("token", () => undefined),
    ).toBeUndefined();
    expect((await run("agent_reputation_credentials")).observed).toMatchObject({
      failures: 0,
    });
    await expect(
      verifyAgentReputationCredential("token", () => {
        throw new Error("key server unreachable: ECONNREFUSED");
      }),
    ).rejects.toThrow();
    expect(await run("agent_reputation_credentials")).toMatchObject({
      status: "warn",
    });
  });
});
