import { expect, test } from "bun:test";
import {
  createAgentMemory,
  createMemoryAgentMemoryStore,
  type AgentMemorySearchIndex,
  type AgentMemoryOptions,
} from "../src";
const actor = { tenantId: "a", userId: "u", agentId: "agent", runId: "active" };
const scope = { ...actor, namespace: "prefs" };
const now = Date.parse("2026-01-01T00:00:00Z");
const write = {
  actor,
  scope,
  requestId: "cutover3:one",
  key: "test",
  value: { item: 1 },
  provenance: {
    sourceType: "user" as const,
    source: "fixture",
    digest: "fixture",
    retrievedAt: new Date(now).toISOString(),
  },
};
const base = () => ({
  mode: "synthetic" as const,
  verifyActor: () => true,
  authorize: () => true,
  epoch: "cutover3",
  store: createMemoryAgentMemoryStore(),
  now: () => now,
});
test("bind retries to actor, input, version, identity and retired request IDs", async () => {
  const m = createAgentMemory(base());
  const first = await m.put(write);
  expect(first).not.toHaveProperty("encodedValue");
  expect(await m.put(write)).toEqual(first);
  for (const change of [
    { value: { item: 2 } },
    { key: "other" },
    { actor: { ...actor, delegationId: "other" } },
    { provenance: { ...write.provenance, digest: "other" } },
    { requestId: "legacy" },
  ])
    await expect(m.put({ ...write, ...change })).rejects.toThrow();
  const update = {
    ...write,
    expectedVersion: 1,
    expectedId: first.id,
    requestId: "cutover3:update",
  };
  const current = await m.put(update);
  expect(await m.put(update)).toEqual(current);
  await expect(m.put(write)).rejects.toThrow();
  await expect(m.delete(actor, scope, write.key, first)).rejects.toThrow();
  await m.delete(actor, scope, write.key, current);
  await expect(m.put(write)).rejects.toThrow();
  await m.put({ ...write, requestId: "cutover3:new" });
  await expect(
    m.put({ ...update, requestId: "cutover3:late" }),
  ).rejects.toThrow();
});
test("unverified actors, mixed ownership and administration fail before access", async () => {
  const m = createAgentMemory(base());
  for (const field of ["tenantId", "agentId", "userId", "runId"])
    await expect(
      m.put({ ...write, scope: { ...scope, [field]: "different" } }),
    ).rejects.toThrow();
  await expect(
    m.put({ ...write, scope: { tenantId: "a", namespace: "shared" } }),
  ).rejects.toThrow();
  await expect(m.list(actor)).rejects.toThrow();
  await expect(m.prune(actor)).rejects.toThrow();
  await expect(m.eraseSubject(actor, "u")).rejects.toThrow();
  await expect(
    createAgentMemory({ ...base(), verifyActor: () => false }).put(write),
  ).rejects.toThrow();
  expect(() =>
    createAgentMemory({
      ...base(),
      mode: "live",
    } as unknown as AgentMemoryOptions),
  ).toThrow();
});
test("no foreign or stale hits reach decoding and exact retries never duplicate index work", async () => {
  let decoded = 0;
  const hits: { id: string; version: number; score: number }[] = [];
  const sent: unknown[] = [];
  const index: AgentMemorySearchIndex = {
    versioned: true,
    destination: "search",
    project: (r) => r.key,
    apply: async (change) => {
      sent.push(change);
    },
    search: async () => hits,
  };
  const m = createAgentMemory({
    ...base(),
    index,
    authorizeAdmin: () => true,
    codec: {
      encode: async (v) => v,
      decode: async (v) => {
        decoded++;
        return v;
      },
    },
  });
  const first = await m.put(write);
  const other = await m.put({
    ...write,
    scope: { ...scope, namespace: "other" },
    requestId: "cutover3:other",
  });
  expect((await m.sync(actor)).pending).toBe(0);
  await m.put(write);
  await m.sync(actor);
  expect(sent).toHaveLength(2);
  expect(sent[0]).not.toHaveProperty("value");
  decoded = 0;
  hits.push(
    { id: first.id, version: 2, score: 1 },
    { id: other.id, version: 1, score: 2 },
  );
  expect(await m.search(actor, scope, "query")).toEqual([]);
  expect(decoded).toBe(0);
  hits[0]!.version = 1;
  expect(await m.search(actor, scope, "query")).toHaveLength(1);
  expect(decoded).toBe(1);
  await expect(m.search(actor, scope, "query", 1)).rejects.toThrow();
  await expect(m.search(actor, scope, "query", -1)).rejects.toThrow();
});
test("subject erasure fences delayed validation and mutating callers cannot change authorization", async () => {
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const m = createAgentMemory({
    ...base(),
    authorizeAdmin: () => true,
    validateWrite: async () => {
      entered.resolve();
      await resume.promise;
      return true;
    },
  });
  const input = structuredClone(write);
  const pending = m.put(input);
  input.actor.userId = "another";
  await entered.promise;
  expect((await m.eraseSubject(actor, "u")).removed).toBe(0);
  resume.resolve();
  await expect(pending).rejects.toThrow();
  expect(await m.get(actor, scope, write.key)).toBeUndefined();
});
test("expiry during decode, bad clocks, adapter failures and retention bypasses", async () => {
  let time = now;
  const m = createAgentMemory({
    ...base(),
    maxTtlMs: 500,
    now: () => time,
    codec: {
      encode: async (v) => v,
      decode: async (v) => {
        time += 100;
        return v;
      },
    },
  });
  for (const expiresAt of [
    undefined,
    "invalid",
    new Date(now).toISOString(),
    new Date(now + 501).toISOString(),
  ])
    await expect(m.put({ ...write, expiresAt })).rejects.toThrow();
  await m.put({ ...write, expiresAt: new Date(now + 100).toISOString() });
  expect(await m.get(actor, scope, write.key)).toBeUndefined();
  time = NaN;
  await expect(m.get(actor, scope, write.key)).rejects.toThrow();
  await expect(
    createAgentMemory({
      ...base(),
      authorize: () => {
        throw Error("private");
      },
    }).put(write),
  ).rejects.toThrow("Agent memory operation failed");
});

test("status lookup failure never reports a committed mutation as failed", async () => {
  const options = base();
  const m = createAgentMemory({
    ...options,
    store: {
      ...options.store,
      pending: async () => {
        throw Error("private");
      },
    },
  });
  const saved = await m.put(write);
  expect(saved.index.pending).toBeNull();
  expect((await m.get(actor, scope, write.key))?.id).toBe(saved.id);
  expect(await m.delete(actor, scope, write.key, saved)).toEqual({
    removed: 1,
    index: { pending: null },
  });
});
