import { expect, test } from "bun:test";
import {
  agentDiscoveryPostgresSchemaSql,
  createPostgresAgentRegistry,
  type RegistryEntry,
} from "../src";
import { transactionClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl =
  process.env.DISCOVERY_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const namespace = { prefix: "app_discovery" };

test.skipIf(!databaseUrl)(
  "an app that may not create schemas keeps its tables under a prefix",
  () =>
    withTenantDatabase(databaseUrl!, async (sql) => {
      const schema = agentDiscoveryPostgresSchemaSql(namespace);
      expect(schema).not.toContain("CREATE SCHEMA");
      await sql.unsafe(schema);
      await sql.unsafe(schema);
      const store = createPostgresAgentRegistry({
        client: transactionClientOf(sql),
        schema: namespace,
      });
      const row: RegistryEntry = {
        digest: "digest",
        firstSeenAt: "2026-07-15T00:00:00.000Z",
        id: "https://agents.example/one",
        lastSeenAt: "2026-07-15T00:00:00.000Z",
        publisherId: "https://example.com",
        revision: 1,
        state: "active",
        updatedAt: "2026-07-15T00:00:00.000Z",
      };
      expect(await store.commit(row, 0)).toBe(true);
      expect(await store.commit(row, 0)).toBe(false);
      expect(await store.commit({ ...row, revision: 2 }, 1)).toBe(true);
      expect((await store.get(row.id))?.revision).toBe(2);
      expect(await store.list("", 10)).toHaveLength(1);
      expect(await sql`select 1 from app_discovery_history`).toHaveLength(2);
    }),
  30000,
);
