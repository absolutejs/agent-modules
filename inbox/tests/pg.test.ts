import { test, expect } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  agentInboxPostgresSchemaSql,
  agentInboxQuarantineSql,
  createAgentInbox,
  createPostgresAgentInboxStore,
  createDrizzleAgentInboxStore,
  type AgentInboxSqlClient,
  type AgentInboxStore,
} from "../src";
import { config, sub, event, schedule } from "./fixture";
const url = process.env.INBOX_TEST_DATABASE_URL;
test.skipIf(!url)(
  "verified cutover, concurrent fanout and fenced claims across SQL and Drizzle",
  async () => {
    const pg = new SQL({ url: url!, max: 5 });
    try {
      const query =
        (db: typeof pg) =>
        async <T>(q: string, params: readonly unknown[] = []) => ({
          rows: [...(await db.unsafe(q, [...params]))] as T[],
        });
      const client: AgentInboxSqlClient = {
        query: query(pg),
        transaction: (fn) =>
          pg.begin((tx) => fn({ query: query(tx as typeof pg) })),
      };
      const sql = createPostgresAgentInboxStore({ client });
      const orm = createDrizzleAgentInboxStore(drizzle({ client: pg }));
      await pg
        .unsafe(await Bun.file(import.meta.dir + "/legacy.sql").text())
        .simple();
      await pg.unsafe(
        `INSERT INTO agent_inbox.messages(id,subscription_id,source,source_event_id,status,not_before,document) VALUES ('old','sub','source','old','leased',now(),'{"target":{"tenantId":"t"}}')`,
      );
      await pg.unsafe(agentInboxPostgresSchemaSql()).simple();
      await expect(sql.transaction("t", async () => 1)).rejects.toThrow(
        "quarantine",
      );
      await pg.unsafe(agentInboxQuarantineSql()).simple();
      await pg.unsafe(agentInboxQuarantineSql()).simple();
      let now = 100;
      const make = (store: AgentInboxStore) =>
        createAgentInbox({
          ...config(store),
          now: () => now,
          mode: "live",
          codec: {
            encode: async (v) => ({ sealed: JSON.stringify(v) }),
            decode: async (v) => JSON.parse((v as { sealed: string }).sealed),
          },
          verifyCompletion: ({ receipt }) => receipt === 1,
          verifyReview: () => true,
        });
      const a = make(sql),
        b = make(orm);
      await b.subscribe(sub);
      await expect(a.ingest({ ...event, eventId: "old" })).rejects.toThrow(
        "conflict",
      );
      const ids = await Promise.all([a.ingest(event), b.ingest(event)]);
      expect(ids[0]).toEqual(ids[1]);
      let calls = 0;
      await Promise.all([
        a.workOne("worker", async () => ++calls),
        b.workOne("worker", async () => ++calls),
      ]);
      expect(calls).toBe(1);
      expect(await b.listMessages("completed")).toHaveLength(1);
      await a.schedule(schedule);
      await Promise.all([a.tickSchedule(), b.tickSchedule()]);
      expect(await b.listMessages("pending")).toHaveLength(1);
      const ready = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const work = b
        .workOne("worker", async () => {
          ready.resolve();
          await release.promise;
          throw Error();
        })
        .catch(() => {});
      await ready.promise;
      now = 2000;
      expect(await a.sweep()).toBe(1);
      expect(await a.workOne("worker", async () => ++calls)).toBeUndefined();
      release.resolve();
      await work;
      const [m] = await a.listMessages("review");
      expect(
        await sql.transaction("t", (t) => t.get("messages", m!.id)),
      ).not.toHaveProperty("encodedPayload");
      expect(
        (
          await b.review({
            id: m!.id,
            attemptId: m!.attemptId!,
            decision: "no_effect",
            reason: "verified",
            evidence: "ref",
          })
        ).status,
      ).toBe("expired");
      await a.ingest({ ...event, eventId: "another" });
      await b.setSubscriptionEnabled({
        id: "sub",
        expectedRevision: 1,
        enabled: false,
      });
      expect(await a.listMessages("cancelled")).toHaveLength(1);
    } finally {
      await pg.close();
    }
  },
  30000,
);
