import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { drizzle as bunSqlDrizzle } from "drizzle-orm/bun-sql";
import { drizzle } from "drizzle-orm/pglite";
import { createDrizzleAgentReputationStore } from "../src/drizzle";

import {
  agentReputationDrizzleSchemaSql,
  agentReputationPostgresSchemaSql,
  createPostgresAgentReputationStore,
  type AgentReputationStore,
} from "../src";
import { claim, review, target, service } from "./fixtures";
async function exercise(store: AgentReputationStore) {
  const r = service(store);
  expect((await r.assess(target)).observations).toBe(0);
  expect(
    (
      await Promise.all([
        r.importReviewed(claim, review),
        r.importReviewed(claim, review),
      ])
    ).sort(),
  ).toEqual([false, true]);
  await expect(
    r.record({ ...claim, issuer: "x", evidenceId: "2" }),
  ).rejects.toThrow();
  expect((await r.assess(target)).evidenceCount).toBe(1);
  const old = await store.get("a", "1");
  await r.dispute("1", review);
  expect(await store.update(old!, 1)).toBe(false);
  expect((await r.assess(target)).evidenceCount).toBe(0);
  await r.restore("1", review);
  expect((await r.assess(target)).evidenceCount).toBe(1);
}
test("v4 remains quarantined", async () => {
  const db = new PGlite();
  try {
    await db.exec(
      "CREATE TABLE agent_reputation_evidence(document jsonb);INSERT INTO agent_reputation_evidence VALUES ('{}');" +
        agentReputationDrizzleSchemaSql(),
    );
    await exercise(
      createDrizzleAgentReputationStore({ db: drizzle({ client: db }) }),
    );
    expect(
      (await db.query("SELECT * FROM agent_reputation_evidence")).rows,
    ).toHaveLength(1);
  } finally {
    await db.close();
  }
}, 30000);
const url = process.env.REPUTATION_TEST_DATABASE_URL;
test.skipIf(!url)("disposable PostgreSQL and Drizzle", async () => {
  const db = new SQL(url!);
  try {
    for (const stmt of (
      agentReputationPostgresSchemaSql() + agentReputationDrizzleSchemaSql()
    ).split(";"))
      if (stmt.trim()) await db.unsafe(stmt);
    await exercise(
      createPostgresAgentReputationStore({
        client: {
          async query<Row>(s: string, args: unknown[] = []) {
            return { rows: (await db.unsafe(s, args)) as Row[] };
          },
        },
      }),
    );
    await exercise(
      createDrizzleAgentReputationStore({ db: bunSqlDrizzle({ client: db }) }),
    );
  } finally {
    await db.close();
  }
});
