import { expect, test } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  agentMemoryPostgresSchemaSql,
  agentMemoryQuarantineSql,
  createAgentMemory,
  createPostgresAgentMemoryStore,
  createDrizzleAgentMemoryStore,
  type AgentMemorySqlClient,
  type AgentMemorySearchIndex,
} from "../src";
test.skipIf(!process.env.MEMORY_TEST_DATABASE_URL)(
  "PostgreSQL and Drizzle share atomic request fences, quarantine and index recovery",
  async () => {
    const pg = new SQL({ url: process.env.MEMORY_TEST_DATABASE_URL!, max: 5 });
    const query =
      (db: typeof pg) =>
      async <T>(q: string, params: readonly unknown[] = []) => ({
        rows: [...(await db.unsafe(q, [...params]))] as T[],
      });
    const client: AgentMemorySqlClient = {
      query: query(pg),
      transaction: (fn) =>
        pg.begin((tx) => fn({ query: query(tx as typeof pg) })),
    };
    try {
      await pg
        .unsafe(
          "CREATE SCHEMA agent_memory; CREATE TABLE agent_memory.records(id text);CREATE TABLE agent_memory.requests(request_id text); INSERT INTO agent_memory.requests VALUES ('cutover3:old');",
        )
        .simple();
      await expect(
        pg
          .unsafe(agentMemoryPostgresSchemaSql("agent_memory"))
          .simple()
          .execute(),
      ).rejects.toThrow();
      await pg
        .unsafe(agentMemoryPostgresSchemaSql() + agentMemoryQuarantineSql())
        .simple();
      const sql = createPostgresAgentMemoryStore({ client });
      const orm = () => createDrizzleAgentMemoryStore(drizzle({ client: pg }));
      let clock = Date.parse("2026-01-01T00:00:00Z");
      let lost = true;
      const indexed = new Map<string, number>();
      const index: AgentMemorySearchIndex = {
        destination: "synthetic",
        versioned: true,
        search: async () => [],
        project: (r) => ({ preview: r.key }),
        apply: async (job) => {
          expect(job).not.toHaveProperty("value");
          indexed.set(job.id, Math.max(job.version, indexed.get(job.id) ?? 0));
          if (lost) throw Error("lost acknowledgement");
        },
      };
      const create = (store: typeof sql) =>
        createAgentMemory({
          store,
          mode: "live",
          epoch: "cutover3",
          authorize: () => true,
          authorizeAdmin: () => true,
          authorizeShared: () => true,
          verifyActor: () => true,
          verifyMigration: (r) => r.evidence === "approved",
          validateWrite: () => true,
          maxTtlMs: 2000,
          now: () => clock,
          index,
          codec: {
            encode: async (value) => ({
              fixture: JSON.stringify(value),
              salt: crypto.randomUUID(),
            }),
            decode: async (v) => JSON.parse((v as { fixture: string }).fixture),
          },
        });
      const a = create(sql),
        b = create(orm());
      const actor = { tenantId: "one", userId: "user", agentId: "agent" },
        scope = { tenantId: "one", namespace: "project" };
      const time = new Date(clock).toISOString();
      const input = {
        actor,
        scope,
        key: "theme",
        value: { color: "blue" },
        expiresAt: new Date(clock + 1000).toISOString(),
        requestId: "cutover3:write",
        provenance: {
          source: "test",
          sourceType: "user" as const,
          digest: "fixture",
          retrievedAt: time,
        },
      };
      await expect(
        a.put({ ...input, requestId: "cutover3:old" }),
      ).rejects.toThrow();
      const [first, second] = await Promise.all([a.put(input), b.put(input)]);
      expect(first.id).toEqual(second.id);
      expect(first.index.pending).toBe(1);
      expect(await b.sync(actor)).toEqual({ pending: 1, failed: 1 });
      lost = false;
      expect(await create(orm()).sync(actor)).toEqual({
        pending: 0,
        failed: 0,
      });
      expect((await b.get(actor, scope, input.key))?.value).toEqual(
        input.value,
      );
      await expect(b.put({ ...input, value: 42 })).rejects.toThrow();
      const changed = {
        ...input,
        actor: { ...actor, userId: "editor" },
        expectedId: first.id,
        expectedVersion: 1,
        value: 1,
      };
      const results = await Promise.allSettled([
        a.put({ ...changed, requestId: "cutover3:two" }),
        b.put({ ...changed, requestId: "cutover3:three" }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      await expect(b.put(input)).rejects.toThrow();
      const [queued] = await sql.jobs("one", 2);
      expect(queued?.version).toBe(2);
      const other = {
        ...input,
        scope: { ...scope, tenantId: "two" },
        actor: { ...actor, tenantId: "two" },
      };
      await b.put(other);
      expect(await b.eraseSubject(actor, "user")).toEqual({
        removed: 1,
        index: { pending: 1 },
      });
      await sql.finish(queued!, true);
      expect((await a.sync(actor)).pending).toBe(0);
      expect(indexed.get(first.id)).toBe(3);
      expect(await a.list(actor)).toEqual([]);
      expect(await b.list(other.actor)).toHaveLength(1);
      await expect(b.put(input)).rejects.toThrow();
      expect(
        await pg.unsafe(
          "SELECT binding FROM agent_memory_v3.requests WHERE tenant_id='one' AND binding IS NOT NULL",
        ),
      ).toHaveLength(0);
      clock += 1000;
      expect(await a.prune(other.actor)).toEqual({
        removed: 1,
        index: { pending: 1 },
      });
      expect((await b.sync(other.actor)).pending).toBe(0);
      const review = {
        operator: actor,
        legacyId: "legacy",
        legacyVersion: 3,
        evidence: "approved",
        subjectIds: ["original-author"],
        write: {
          ...input,
          expiresAt: new Date(clock + 500).toISOString(),
          requestId: "cutover3:import",
        },
      };
      await expect(
        a.migrate({ ...review, evidence: "pending" }),
      ).rejects.toThrow();
      const imported = await b.migrate(review);
      expect((await a.migrate(review)).id).toBe(imported.id);
      expect((await b.eraseSubject(actor, "original-author")).removed).toBe(1);
      await expect(a.migrate(review)).rejects.toThrow();
    } finally {
      await pg.close();
    }
  },
  30000,
);
