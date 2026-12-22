import { expect, test } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  agentRuntimePostgresSchemaSql,
  migrateAgentRunOwner,
  type AgentRuntimeSqlClient,
  createDrizzleAgentRuntimeStore,
  createPostgresAgentRuntimeStore,
  type AgentRuntimeStore,
} from "../src";

const databaseUrl = process.env.DATABASE_URL;

const run = (id: string, now: string) => ({
  actor: { agentId: "agent", tenantId: "tenant", userId: "user" },
  agent: {
    descriptorDigest: "sha256:test",
    descriptorId: "agent:test",
    descriptorVersion: "1.0.0",
  },
  budget: {},
  createdAt: now,
  goal: "claim",
  id,
  input: {},
  status: "queued" as const,
  updatedAt: now,
  usage: {
    actions: 0,
    costMicros: 0,
    inputTokens: 0,
    outputTokens: 0,
    spendMinor: 0,
    wallTimeMs: 0,
  },
  version: 1,
});

/* A worker that dies after a cancel request leaves the run running with an
 * expired lease. Another worker must still claim it, to finish cancelling. */
const claimsAbandonedCancelledRun = async (store: AgentRuntimeStore) => {
  const started = new Date(Date.now() - 60_000);
  await store.createRun(
    run(`run-${crypto.randomUUID()}`, started.toISOString()),
  );
  const claimed = await store.claimDue({
    leaseExpiresAt: new Date(started.getTime() + 1_000).toISOString(),
    now: started.toISOString(),
    workerId: "gone",
  });
  expect(claimed?.leaseOwner).toBe("gone");
  await store.requestCancel({
    now: new Date(started.getTime() + 500).toISOString(),
    runId: claimed!.id,
  });
  const reclaimed = await store.claimDue({
    leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
    now: new Date().toISOString(),
    workerId: "worker-2",
  });
  expect(reclaimed?.id).toBe(claimed!.id);
  expect(reclaimed?.cancelRequestedAt).toBeDefined();
};

test.skipIf(!databaseUrl)(
  "Postgres and Drizzle stores claim an abandoned cancelled run",
  async () => {
    const sql = new SQL(databaseUrl!);
    const namespaces = ["pg", "drizzle"].map(
      (kind) =>
        `agent_runtime_claim_${kind}_${crypto.randomUUID().slice(0, 8)}`,
    );
    try {
      for (const namespace of namespaces)
        await sql.unsafe(agentRuntimePostgresSchemaSql(namespace));
      const query = async <Row>(
        client: SQL,
        text: string,
        params: readonly unknown[] = [],
      ) => ({
        // As node-postgres does: parameters go as text, typed by the query.
        // Bun binds a string as JSON, so `::jsonb` would store a JSON string.
        rows: (await client.unsafe(
          text.replaceAll(/(\$\d+)::jsonb/gu, "$1::text::jsonb"),
          params.map((value) =>
            typeof value === "number" ? String(value) : value,
          ),
        )) as Row[],
      });
      const client: AgentRuntimeSqlClient = {
        query: (text, params) => query(sql, text, params),
        transaction: (work) =>
          sql.begin((tx) =>
            work({ query: (text, params) => query(tx, text, params) }),
          ),
      };
      const store = createPostgresAgentRuntimeStore({
        client,
        schema: namespaces[0],
      });
      await claimsAbandonedCancelledRun(store);
      const legacy = run("legacy", new Date().toISOString());
      legacy.actor.userId = "";
      await store.createRun(legacy);
      const review = {
        runId: "legacy",
        version: legacy.version,
        tenantId: "tenant",
        userId: "verified",
        operator: "admin",
        evidence: "roster",
      };
      await expect(
        migrateAgentRunOwner(
          client,
          { ...review, tenantId: "wrong" },
          namespaces[0],
        ),
      ).rejects.toThrow();
      await migrateAgentRunOwner(client, review, namespaces[0]);
      expect((await store.getRun("legacy"))?.actor.userId).toBe("verified");
      await expect(
        migrateAgentRunOwner(client, review, namespaces[0]),
      ).rejects.toThrow();
      await claimsAbandonedCancelledRun(
        createDrizzleAgentRuntimeStore(drizzle({ client: sql }), {
          namespace: namespaces[1],
        }),
      );
    } finally {
      for (const namespace of namespaces)
        await sql.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
      await sql.close();
    }
  },
);
