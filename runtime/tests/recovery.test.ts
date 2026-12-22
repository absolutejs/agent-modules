import { expect, test } from "bun:test";
import { SQL } from "bun";
import { spendSchemaSql, type SpendPolicy } from "@absolutejs/billing/spend";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";
import {
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  AgentEffectDeferredError,
  type AgentEffectExecutor,
  type AgentDriver,
} from "../src";
const actor = { tenantId: "t", userId: "u", agentId: "a" };
const start = {
  actor,
  agent: { descriptorId: "id", descriptorDigest: "d", descriptorVersion: "1" },
  input: {},
  goal: "g",
};
const driver: AgentDriver = {
  next: async ({ steps }) =>
    steps.length
      ? { type: "complete", output: 1 }
      : { type: "effect", name: "send", input: {}, idempotencyKey: "one" },
};
const policy = () => ({ kind: "no-cost" as const });
const defaults: AgentEffectExecutor = {
  durable: true,
  async cancel() {},
  async submit() {
    return 1;
  },
  async lookup() {
    throw Error("unknown");
  },
};
test("completion loss never submits again, holds ambiguous evidence and recovers only by lookup", async () => {
  const store = createMemoryAgentRuntimeStore();
  let time = 0,
    calls = 0,
    available = false,
    fail = true;
  const runtime = createAgentRuntime({
    driverSpend: policy,
    driver,
    store: {
      ...store,
      appendStep: async (a) => {
        if (fail && a.step.kind === "effect.completed") {
          fail = false;
          throw Error("commit lost");
        }
        return store.appendStep(a);
      },
    },
    effects: {
      ...defaults,
      async submit() {
        return ++calls;
      },
      async lookup() {
        if (!available) throw Error("PRIVATE_FIXTURE");
        return 1;
      },
    },
    now: () => time,
  });
  const { id } = await runtime.start(start);
  await expect(runtime.workOne("one")).rejects.toThrow();
  time += 31000;
  expect((await runtime.workOne("two"))?.error?.code).toBe("review_required");
  expect(JSON.stringify(await runtime.inspect(id, actor))).not.toContain(
    "PRIVATE_FIXTURE",
  );
  time += 31000;
  available = true;
  expect((await runtime.workOne("three"))?.status).toBe("completed");
  expect(calls).toBe(1);
  expect(
    await runtime.inspect(id, { ...actor, userId: "other" }),
  ).toBeUndefined();
  expect(
    await runtime.cancel(id, { ...actor, tenantId: "other" }),
  ).toBeUndefined();
});
test("cancel in the request hook blocks submission", async () => {
  let calls = 0;
  const runtime = createAgentRuntime({
    driver,
    driverSpend: policy,
    store: createMemoryAgentRuntimeStore(),
    effects: {
      ...defaults,
      async submit() {
        calls++;
      },
    },
    onEvent: async (e) => {
      if (e.type === "step.appended" && e.step.kind === "effect.requested")
        await runtime.cancel(e.run.id, actor);
    },
  });
  await runtime.start(start);
  expect((await runtime.workOne("w"))?.status).toBe("cancelled");
  expect(calls).toBe(0);
});
test("pending cancellation requires confirmed outcome", async () => {
  let calls = 0;
  const runtime = createAgentRuntime({
    driver,
    driverSpend: policy,
    store: createMemoryAgentRuntimeStore(),
    effects: {
      ...defaults,
      async submit() {
        throw new AgentEffectDeferredError(
          new Date(Date.now() + 60000).toISOString(),
        );
      },
      async cancel() {
        calls++;
      },
    },
  });
  const { id } = await runtime.start(start);
  await runtime.workOne("w");
  expect((await runtime.cancel(id, actor))?.status).toBe("waiting");
  expect((await runtime.workOne("x"))?.error?.code).toBe("review_required");
  expect(calls).toBeGreaterThan(0);
});
test("changed inputs under a consumed key cannot evade budget", async () => {
  let calls = 0;
  const runtime = createAgentRuntime({
    driver: {
      async next() {
        return {
          type: "effect",
          name: "pay",
          input: { calls },
          idempotencyKey: "one",
        };
      },
    },
    driverSpend: policy,
    store: createMemoryAgentRuntimeStore(),
    effects: {
      ...defaults,
      async submit() {
        return ++calls;
      },
    },
  });
  await runtime.start({ ...start, budget: { actions: 1 } });
  expect((await runtime.workOne("w"))?.error?.code).toBe("duplicate_effect");
  expect(calls).toBe(1);
});
test.skipIf(!process.env.DATABASE_URL)(
  "paid driver commit loss preserves one Billing debit and waits for review",
  async () => {
    const pg = new SQL({ url: process.env.DATABASE_URL!, max: 3 });
    const schema = "bill_" + crypto.randomUUID().slice(0, 8);
    const query =
      (db: typeof pg) =>
      async <T>(q: string, v: readonly unknown[] = []) => ({
        rows: [
          ...(await db.unsafe(q.replaceAll("::jsonb", "::text::jsonb"), [
            ...v,
          ])),
        ] as T[],
      });
    const client: SpendPolicy["client"] = {
      query: query(pg),
      transaction: async (fn) =>
        pg.begin((tx) => fn({ query: query(tx as typeof pg) })),
    };
    try {
      await pg.unsafe(spendSchemaSql(schema)).simple();
      await createProviderBudget(client, schema).configure({
        scope: "tenant",
        period: "day",
        maxMicros: 100,
        maxRequests: 10,
      });
      let calls = 0,
        time = 0,
        review = false;
      const store = createMemoryAgentRuntimeStore();
      const runtime = createAgentRuntime({
        store: {
          ...store,
          appendStep: async (a) => {
            if (a.step.kind === "completed" && !review) throw Error("lost");
            return store.appendStep(a);
          },
        },
        effects: defaults,
        now: () => time,
        driver: {
          async next() {
            calls++;
            return { type: "complete", output: 1 };
          },
        },
        driverSpend: ({ billingRunId }) => ({
          kind: "paid",
          mode: "direct",
          policy: {
            client,
            schema,
            runId: billingRunId,
            authorizationId: "approval",
            scope: "tenant",
            period: "day",
            maxMicros: 10,
            maxRequests: 1,
            approve: async () => ({
              enforced: true,
              maximumMicros: 10,
              requestDigest: "bound",
            }),
            lookup: async (permit) => ({
              ...permit,
              outcome: "fulfilled",
              actualMicros: 6,
              evidence: "receipt",
            }),
          },
        }),
        recoverDriver: async () =>
          review
            ? {
                operator: "operator",
                evidence: "receipt",
                transition: { type: "complete", output: 1 },
              }
            : undefined,
      });
      await runtime.start(start);
      await expect(runtime.workOne("a")).rejects.toThrow("lost");
      time += 31000;
      expect((await runtime.workOne("b"))?.error?.code).toBe("review_required");
      review = true;
      time += 31000;
      expect((await runtime.workOne("c"))?.status).toBe("completed");
      expect(calls).toBe(1);
      const rows = await pg.unsafe(
        "select actual::int as actual from " + schema + ".attempts",
      );
      expect(rows.map((r: { actual: number }) => r.actual)).toEqual([6]);
    } finally {
      await pg.close();
    }
  },
);
