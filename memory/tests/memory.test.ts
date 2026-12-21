import { describe, expect, test } from "bun:test";
import { createAgentMemory, createMemoryAgentMemoryStore } from "../src";
import {
  type AgentMemoryHealthCheckName,
  clearAgentMemoryHealthLog,
  createAgentMemoryHealthChecks,
} from "../src/health";
const actor = { tenantId: "tenant", userId: "user", agentId: "agent" };
const scope = {
  tenantId: "tenant",
  userId: "user",
  agentId: "agent",
  namespace: "preferences",
};
const provenance = {
  source: "user://user",
  sourceType: "user" as const,
  retrievedAt: "2026-07-15T00:00:00Z",
  digest: "sha256:abc",
  taints: ["user-controlled"],
};
describe("agent memory", () => {
  test("enforces bounded retention and inventories only the actor tenant", async () => {
    const store = createMemoryAgentMemoryStore();
    const memory = createAgentMemory({
      store,
      authorize: ({ actor, scope }) => actor.tenantId === scope.tenantId,
      requireExpiration: true,
      maxTtlMs: 86_400_000,
      now: () => Date.parse("2026-07-15T00:00:00Z"),
    });
    await expect(
      memory.put({
        actor,
        scope,
        key: "missing-expiry",
        value: true,
        provenance,
        requestId: "missing-expiry",
      }),
    ).rejects.toThrow("expiration is required");
    await memory.put({
      actor,
      scope,
      key: "theme",
      value: "dark",
      provenance,
      expiresAt: "2026-07-16T00:00:00Z",
      requestId: "theme",
    });
    expect(await memory.list(actor)).toHaveLength(1);
    expect(await memory.list({ ...actor, tenantId: "other" })).toHaveLength(0);
  });

  test("scopes, encrypts, expires, authorizes, and erases provenance-bearing memory", async () => {
    let clock = Date.parse("2026-07-15T00:00:00Z");
    const memory = createAgentMemory({
      store: createMemoryAgentMemoryStore(),
      authorize: ({ actor, scope }) => actor.tenantId === scope.tenantId,
      codec: {
        encode: async (value) => ({ ciphertext: btoa(JSON.stringify(value)) }),
        decode: async (value) => JSON.parse(atob((value as any).ciphertext)),
      },
      now: () => clock,
      id: () => "memory-1",
    });
    const saved = await memory.put({
      actor,
      scope,
      key: "theme",
      value: "dark",
      provenance,
      expiresAt: "2026-07-16T00:00:00Z",
      requestId: "request-1",
    });
    expect(saved.provenance.taints).toEqual(["user-controlled"]);
    expect((await memory.get(actor, scope, "theme"))?.value).toBe("dark");
    await expect(
      memory.get({ ...actor, tenantId: "other" }, scope, "theme"),
    ).rejects.toThrow("Cross-tenant");
    clock = Date.parse("2026-07-17T00:00:00Z");
    expect(await memory.get(actor, scope, "theme")).toBeUndefined();
    expect(await memory.prune()).toBe(1);
  });
});

describe("health", () => {
  const run = async (name: AgentMemoryHealthCheckName) => {
    const check = createAgentMemoryHealthChecks({ graceMs: 0 }).find(
      (entry) => entry.name === name,
    );
    if (!check) throw new Error(`no check ${name}`);
    return check.check();
  };
  const refused = async (): Promise<never> => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
  };
  const put = (memory: ReturnType<typeof createAgentMemory>, key: string) =>
    memory.put({
      actor,
      scope,
      key,
      value: key,
      provenance,
      requestId: key,
    });
  const authorize = () => true;

  test("a version conflict is a decision; a store failing fails", async () => {
    clearAgentMemoryHealthLog();
    const memory = createAgentMemory({
      store: createMemoryAgentMemoryStore(),
      authorize,
    });
    await put(memory, "theme");
    for (let index = 0; index < 3; index += 1)
      await memory
        .put({
          actor,
          scope,
          key: "theme",
          value: index,
          provenance,
          requestId: `again-${index}`,
          expectedVersion: 99,
        })
        .catch(() => undefined);
    expect((await run("agent_memory_store")).status).toBe("pass");
    const broken = createAgentMemory({
      store: { ...createMemoryAgentMemoryStore(), get: refused },
      authorize,
    });
    for (const key of ["a", "b", "c"])
      await put(broken, key).catch(() => undefined);
    expect(await run("agent_memory_store")).toMatchObject({
      observed: { failing: ["store.get"] },
      status: "fail",
    });
  });

  test("values that won't decrypt fail the codec", async () => {
    clearAgentMemoryHealthLog();
    const memory = createAgentMemory({
      store: createMemoryAgentMemoryStore(),
      authorize,
      codec: { decode: refused, encode: async (value) => value },
    });
    for (const key of ["a", "b", "c"])
      await put(memory, key).catch(() => undefined);
    expect(await run("agent_memory_codec")).toMatchObject({
      message: expect.stringContaining("the key changed"),
      status: "fail",
    });
  });

  test("a search index that keeps failing degrades search", async () => {
    clearAgentMemoryHealthLog();
    const memory = createAgentMemory({
      store: createMemoryAgentMemoryStore(),
      authorize,
      index: { remove: refused, search: refused, upsert: refused },
    });
    for (let index = 0; index < 3; index += 1)
      await memory.search(actor, scope, "theme").catch(() => undefined);
    expect(await run("agent_memory_index")).toMatchObject({
      observed: { failing: ["index.search"] },
      status: "fail",
    });
  });
});
