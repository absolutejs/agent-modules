import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  agentReputationPostgresSchemaSql,
  createPostgresAgentReputationStore,
} from "../src";
import { createDrizzleAgentReputationStore } from "../src/drizzle";
import { claim, review, service, target } from "./fixtures";
import { transactionClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl =
  process.env.REPUTATION_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const namespace = { prefix: "app_reputation" };

test.skipIf(!databaseUrl)(
  "an app that may not create schemas keeps its tables under a prefix",
  () =>
    withTenantDatabase(databaseUrl!, async (sql) => {
      const schema = agentReputationPostgresSchemaSql(namespace);
      expect(schema).not.toContain("CREATE SCHEMA");
      await sql.unsafe(schema);
      await sql.unsafe(schema);
      const client = transactionClientOf(sql);
      const stores = [
        createPostgresAgentReputationStore({ client, schema: namespace }),
        createDrizzleAgentReputationStore({
          db: drizzle({ client: sql }),
          schema: namespace,
        }),
      ];
      for (const store of stores) {
        const reputation = service(store);
        expect(await reputation.importReviewed(claim, review)).toBe(true);
        expect(await reputation.importReviewed(claim, review)).toBe(false);
        expect((await reputation.assess(target)).evidenceCount).toBe(1);
        await reputation.dispute("1", review);
        expect((await reputation.assess(target)).evidenceCount).toBe(0);
        await sql.unsafe("delete from app_reputation_evidence_v5");
      }
    }),
  30000,
);
