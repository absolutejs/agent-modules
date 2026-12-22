import { test, expect } from "bun:test";
import {
  createAgentInbox as make,
  createAgentInboxWebhookHandler,
  createAgentRuntimeInboxHandler,
  type AgentInboxStore,
} from "../src";
import { config, actor, sub, event, schedule } from "./fixture";
test("atomic fanout, immutable verified identity, no retroactive deliveries", async () => {
  let n = 0;
  const opts = config();
  const a = make({
    ...opts,
    codec: {
      encode: async (v) => {
        if (++n === 2) throw Error();
        return v;
      },
      decode: async (v) => v,
    },
  });
  await a.subscribe(sub);
  await a.subscribe({ ...sub, id: "2" });
  await expect(a.ingest(event)).rejects.toThrow();
  expect(await a.listMessages()).toEqual([]);
  const ids = await a.ingest(event);
  expect(ids.length).toBe(2);
  await a.subscribe({ ...sub, id: "3" });
  expect(await a.ingest(event)).toEqual(ids);
  await expect(
    a.ingest({ ...event, body: new Uint8Array([2]) }),
  ).rejects.toThrow();
  await expect(a.ingest({ ...event, kind: "other" })).rejects.toThrow();
  expect(
    await a.ingest({ ...event, headers: new Headers({ stream: "different" }) }),
  ).toEqual([]);
  expect(
    await make({
      ...opts,
      actor: { ...actor, userId: "another" },
    }).listMessages(),
  ).toEqual([]);
  await expect(
    make({ ...opts, verifyActor: () => false }).listMessages(),
  ).rejects.toThrow();
  await expect(
    make({ ...opts, actor: { ...actor, tenantId: "another" } }).ingest(event),
  ).rejects.toThrow();
  expect(() =>
    make({
      ...opts,
      mode: "live",
      codec: { encode: async (v) => v, decode: async (v) => v },
    }),
  ).toThrow();
});
test("lost completion never redelivers and resolution requires evidence and new approval", async () => {
  const opts = config();
  let calls = 0,
    fail = true;
  const store: AgentInboxStore = {
    durable: false,
    transaction: (tenant, work) =>
      opts.store.transaction(tenant, (t) =>
        work({
          ...t,
          save: async (k, id, r) => {
            if (fail && "status" in r && r.status === "completed") {
              fail = false;
              throw Error("private");
            }
            await t.save(k, id, r);
          },
        }),
      ),
  };
  const a = make({
    ...opts,
    store,
    verifyReview: ({ review }) => review.evidence === "verified",
  });
  await a.subscribe(sub);
  await a.ingest(event);
  const send = async () => ++calls;
  await expect(a.workOne("w", send)).rejects.toThrow("unavailable");
  await make(opts).workOne("w", send);
  expect(calls).toBe(1);
  const [m] = await a.listMessages("review");
  const review = {
    id: m!.id,
    attemptId: m!.attemptId!,
    decision: "no_effect" as const,
    evidence: "verified",
    reason: "checked",
  };
  await expect(a.review(review)).rejects.toThrow();
  await expect(
    a.review({ ...review, decision: "completed", evidence: "unknown" }),
  ).rejects.toThrow();
  await a.review({ ...review, decision: "completed" });
  await a.workOne("w", send);
  expect(calls).toBe(1);
  expect(
    await store.transaction("t", (t) => t.get("messages", review.id)),
  ).not.toHaveProperty("encodedPayload");
});
test("only pre-dispatch failures automatically retry, stale approvals cannot be reused", async () => {
  let now = 0,
    allow = false;
  const a = make({
    ...config(),
    now: () => now,
    authorize: (r) => r.operation !== "dispatch" || allow,
    verifyReview: () => true,
  });
  await a.subscribe(sub);
  await a.ingest(event);
  let count = 0;
  const send = async () => {
    count++;
    throw Error();
  };
  await a.workOne("w", send).catch(() => {});
  expect(count).toBe(0);
  now = 4000;
  allow = true;
  await a.workOne("w", send).catch(() => {});
  const [r] = await a.listMessages("review");
  const review = {
    id: r!.id,
    attemptId: r!.attemptId!,
    decision: "no_effect" as const,
    evidence: "verified",
    reason: "checked",
    approvalId: "new",
  };
  await a.review(review);
  await expect(a.review(review)).rejects.toThrow();
  await a.workOne("w", async () => count++);
  expect(count).toBe(2);
});
test("disable signals active handling and cancels queued deliveries permanently", async () => {
  const a = make(config());
  await a.subscribe(sub);
  await a.ingest(event);
  await a.ingest({ ...event, eventId: "2" });
  const ready = Promise.withResolvers<void>();
  const work = a
    .workOne("w", async ({ signal }) => {
      ready.resolve();
      await new Promise<void>((r) =>
        signal.addEventListener("abort", () => r()),
      );
      throw Error();
    })
    .catch(() => {});
  await ready.promise;
  await a.setSubscriptionEnabled({
    id: "sub",
    enabled: false,
    expectedRevision: 1,
  });
  await work;
  await a.setSubscriptionEnabled({
    id: "sub",
    enabled: true,
    expectedRevision: 2,
  });
  expect(await a.listMessages("cancelled")).toHaveLength(1);
  expect(await a.listMessages("review")).toHaveLength(1);
  expect(await a.workOne("w", async () => 1)).toBeUndefined();
});
test("schedule coalesces missed ticks, skips disabled time and expires payload", async () => {
  let now = 12345;
  const opts = config(),
    a = make({ ...opts, now: () => now });
  await a.schedule(schedule);
  expect(await a.tickSchedule()).toBeUndefined();
  now = 30100;
  await Promise.all([a.tickSchedule(), a.tickSchedule()]);
  const [m] = await a.listMessages();
  expect(m?.expiresAt).toBe(new Date(31000).toISOString());
  now = 31000;
  expect(await a.sweep()).toBe(1);
  expect(
    await opts.store.transaction("t", (t) => t.get("messages", m!.id)),
  ).not.toHaveProperty("encodedPayload");
  await a.setScheduleEnabled({
    id: "clock",
    enabled: false,
    expectedRevision: 1,
  });
  now = 50100;
  await a.setScheduleEnabled({
    id: "clock",
    enabled: true,
    expectedRevision: 2,
  });
  expect(await a.tickSchedule()).toBeUndefined();
});
test("lost Runtime acceptance reconciles only a matching run and forwards cancellation", async () => {
  let starts = 0,
    cancelled = "",
    run: any;
  const opts = config();
  const runtime = createAgentRuntimeInboxHandler({
    async start(request) {
      starts++;
      run = { ...request, id: request.idempotencyKey };
      throw Error();
    },
    async inspect() {
      return { run };
    },
    async cancel(id) {
      cancelled = id;
      return { id, status: "cancelled" };
    },
  });
  const a = make({ ...opts, runtime });
  await a.subscribe(sub);
  const [m] = await a.ingest(event);
  await expect(a.workOne("w")).rejects.toThrow();
  const b = make({ ...opts, runtime });
  const goal = run.goal;
  run.goal = "other";
  await expect(b.reconcile(m!.id)).rejects.toThrow();
  run.goal = goal;
  expect((await b.reconcile(m!.id)).runId).toBe("inbox:" + m!.id);
  expect((await b.cancelMessage(m!.id)).cancellationForwarded).toBe(true);
  expect(cancelled).toBe(run.id);
  expect(starts).toBe(1);
});
test("webhook rejects oversized and stalled bodies before ingest", async () => {
  let calls = 0;
  const h = createAgentInboxWebhookHandler(async () => calls++, {
    source: "s",
    maxBodyBytes: 2,
    timeoutMs: 20,
  });
  for (const size of [3, 0]) {
    const response = await h(
      new Request("https://example.org", {
        method: "POST",
        headers: { "x-event-id": "id", "x-event-type": "kind" },
        body: new ReadableStream({
          start(c) {
            if (size) c.enqueue(new Uint8Array(size));
          },
        }),
      }),
    );
    expect(response.status).toBe(size ? 413 : 408);
  }
  expect(calls).toBe(0);
});
