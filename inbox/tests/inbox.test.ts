import { describe, expect, test } from "bun:test";
import {
  createAgentInbox,
  createMemoryAgentInboxStore,
  type AgentInboxCodec,
  type AgentInboxVerifier,
} from "../src";
import {
  type AgentInboxHealthCheckName,
  clearAgentInboxHealthLog,
  createAgentInboxHealthChecks,
} from "../src/health";
const target = {
  tenantId: "tenant",
  userId: "user",
  agentId: "agent",
  agent: {
    descriptorId: "https://agent.example",
    descriptorVersion: "1",
    descriptorDigest: "sha256:abc",
  },
  budget: {
    actions: 3,
    costMicros: 100,
    inputTokens: 100,
    outputTokens: 100,
    spendMinor: 0,
    wallTimeMs: 60_000,
  },
  goal: "Handle verified event",
};
describe("agent inbox", () => {
  test("verifies, deduplicates, leases, and delivers subscribed events", async () => {
    const store = createMemoryAgentInboxStore();
    let handled = 0;
    const inbox = createAgentInbox({
      mode: "synthetic",
      actor: { tenantId: "tenant", userId: "user", agentId: "agent" },
      verifyActor: () => true,
      authorize: () => true,
      store,
      verifiers: {
        github: {
          id: "github-sha256",
          verify: async ({ eventId }) => ({
            valid: true,
            eventId,
            source: "github",
            kind: "push",
            stream: "main",
            tenantId: "tenant",
            payload: { eventId },
            proof: { signature: "ok" },
          }),
        },
      },
      now: () => Date.parse("2026-07-15T00:00:00Z"),
    });
    await inbox.subscribe({
      id: "sub",
      target,
      source: "github",
      stream: "main",
      kinds: ["push"],
      maxAttempts: 3,
      messageTtlMs: 60_000,
      enabled: true,
      createdAt: "2026-07-15T00:00:00Z",
    });
    const input = {
      source: "github",
      eventId: "evt",
      kind: "push",
      body: new TextEncoder().encode("{}"),
      headers: new Headers(),
    };
    const first = await inbox.ingest(input);
    expect(first).toHaveLength(1);
    expect((await inbox.ingest(input))[0]?.id).toBe(first[0]?.id);
    await inbox.workOne("worker", async ({ payload }) => {
      handled++;
      expect(payload).toEqual({ eventId: "evt" });
    });
    expect(handled).toBe(1);
  });
  test("materializes deterministic schedule occurrences once", async () => {
    const store = createMemoryAgentInboxStore();
    const inbox = createAgentInbox({
      mode: "synthetic",
      actor: { tenantId: "tenant", userId: "user", agentId: "agent" },
      verifyActor: () => true,
      authorize: () => true,
      store,
      verifiers: {},
      codec: {
        encode: async (value) => ({ ciphertext: btoa(JSON.stringify(value)) }),
        decode: async (value) =>
          JSON.parse(atob((value as { ciphertext: string }).ciphertext)),
      },
      now: () => Date.parse("2026-07-15T00:00:00Z"),
    });
    await inbox.schedule({
      id: "daily",
      target,
      source: "schedule",
      kind: "tick",
      payload: {},
      intervalMs: 60_000,
      nextAt: "2026-07-15T00:00:00Z",
      enabled: true,
      maxAttempts: 3,
      messageTtlMs: 60_000,
      createdAt: "2026-07-14T00:00:00Z",
    });
    const [stored] = await inbox.listSchedules();
    expect(stored).not.toHaveProperty("payload");
    expect(stored).not.toHaveProperty("encodedPayload");
    expect((await inbox.tickSchedule())?.sourceEventId).toBe(
      "daily:2026-07-15T00:00:00.000Z",
    );
    expect(await inbox.tickSchedule()).toBeUndefined();
  });
  test("inventories and disables tenant triggers and cancels pending messages", async () => {
    const store = createMemoryAgentInboxStore();
    const inbox = createAgentInbox({
      mode: "synthetic",
      actor: { tenantId: "tenant", userId: "user", agentId: "agent" },
      verifyActor: () => true,
      authorize: () => true,
      store,
      verifiers: {
        github: {
          id: "github-sha256",
          verify: async ({ eventId }) => ({
            valid: true,
            eventId,
            source: "github",
            kind: "push",
            stream: "main",
            tenantId: "tenant",
            payload: {},
          }),
        },
      },
      now: () => Date.parse("2026-07-15T00:00:00Z"),
    });
    await inbox.subscribe({
      id: "sub",
      target,
      source: "github",
      stream: "main",
      kinds: ["push"],
      maxAttempts: 3,
      messageTtlMs: 60_000,
      enabled: true,
      createdAt: "2026-07-15T00:00:00Z",
    });
    const [message] = await inbox.ingest({
      source: "github",
      eventId: "evt",
      kind: "push",
      body: new TextEncoder().encode("{}"),
      headers: new Headers(),
    });
    expect(await inbox.listSubscriptions()).toHaveLength(1);
    expect(await inbox.listMessages()).toHaveLength(1);
    expect(
      await inbox.setSubscriptionEnabled({
        id: "sub",
        expectedRevision: 1,
        enabled: false,
      }),
    ).toBe(true);
    expect((await inbox.cancelMessage(message!.id)).status).toBe("cancelled");
    expect((await inbox.listMessages())[0]?.status).toBe("cancelled");
  });
});

describe("health", () => {
  const run = async (name: AgentInboxHealthCheckName) => {
    const check = createAgentInboxHealthChecks({ graceMs: 0 }).find(
      (entry) => entry.name === name,
    );
    if (!check) throw new Error(`no check ${name}`);
    return check.check();
  };
  const refused = async (): Promise<never> => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
  };
  const event = (eventId: string) => ({
    source: "github",
    eventId,
    kind: "push",
    body: new TextEncoder().encode("{}"),
    headers: new Headers(),
  });
  const subscribed = async (
    verify: AgentInboxVerifier["verify"],
    codec?: AgentInboxCodec,
  ) => {
    const inbox = createAgentInbox({
      mode: "synthetic",
      actor: { tenantId: "tenant", userId: "user", agentId: "agent" },
      verifyActor: () => true,
      authorize: () => true,
      store: createMemoryAgentInboxStore(),
      verifiers: { github: { id: "github-sha256", verify } },
      ...(codec && { codec }),
    });
    await inbox.subscribe({
      id: "sub",
      target,
      source: "github",
      stream: "main",
      kinds: ["push"],
      maxAttempts: 3,
      messageTtlMs: 60_000,
      enabled: true,
      createdAt: "2026-07-15T00:00:00Z",
    });
    return inbox;
  };
  const valid: AgentInboxVerifier["verify"] = async ({ eventId }) => ({
    valid: true,
    eventId,
    source: "github",
    kind: "push",
    stream: "main",
    tenantId: "tenant",
    payload: { eventId },
  });

  test("a forged webhook is a decision; a verifier throwing fails", async () => {
    clearAgentInboxHealthLog();
    const forged = await subscribed(async () => ({ valid: false }));
    for (const id of ["a", "b", "c"])
      await forged.ingest(event(id)).catch(() => undefined);
    expect((await run("agent_inbox_verifiers")).status).toBe("pass");
    const broken = await subscribed(refused);
    for (const id of ["a", "b", "c"])
      await broken.ingest(event(id)).catch(() => undefined);
    expect(await run("agent_inbox_verifiers")).toMatchObject({
      observed: { failing: ["github"] },
      status: "fail",
    });
  });

  test("a store that keeps failing fails, keyed by method", async () => {
    clearAgentInboxHealthLog();
    const inbox = createAgentInbox({
      mode: "synthetic",
      actor: { tenantId: "tenant", userId: "user", agentId: "agent" },
      verifyActor: () => true,
      authorize: () => true,
      store: { ...createMemoryAgentInboxStore(), transaction: refused },
      verifiers: {},
    });
    for (const worker of ["a", "b", "c"])
      await inbox.workOne(worker, async () => undefined).catch(() => undefined);
    expect(await run("agent_inbox_store")).toMatchObject({
      observed: { failing: ["store.transaction"] },
      status: "fail",
    });
  });

  test("payloads that won't decrypt fail the codec", async () => {
    clearAgentInboxHealthLog();
    const inbox = await subscribed(valid, {
      decode: refused,
      encode: async (value) => value,
    });
    for (const id of ["a", "b", "c"]) await inbox.ingest(event(id));
    for (const worker of ["a", "b", "c"])
      await inbox.workOne(worker, async () => undefined).catch(() => undefined);
    expect(await run("agent_inbox_codec")).toMatchObject({
      message: expect.stringContaining("the key changed"),
      status: "fail",
    });
  });

  test("handlers that keep failing degrade deliveries", async () => {
    clearAgentInboxHealthLog();
    const inbox = await subscribed(valid);
    for (const id of ["a", "b", "c"]) await inbox.ingest(event(id));
    for (const worker of ["a", "b", "c"])
      await inbox.workOne(worker, refused).catch(() => undefined);
    expect(await run("agent_inbox_handlers")).toMatchObject({
      observed: { failing: ["handler"] },
      status: "fail",
    });
    expect((await run("agent_inbox_store")).status).toBe("pass");
  });
});
