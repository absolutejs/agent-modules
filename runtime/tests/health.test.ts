import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  AgentEffectDeferredError,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  type AgentRuntimeStore,
  type AgentTransition,
} from "../src";
import {
  clearAgentRuntimeHealthLog,
  createAgentRuntimeHealthChecks,
  type AgentRuntimeHealthCheckName,
  type AgentRuntimeHealthOptions,
} from "../src/health";

beforeEach(() => clearAgentRuntimeHealthLog());
afterEach(() => clearAgentRuntimeHealthLog());

const actor = { tenantId: "tenant-1", userId: "user-1", agentId: "agent-1" };
const agent = {
  descriptorId: "https://agent.example/.well-known/absolute-agent.json",
  descriptorVersion: "1.0.0",
  descriptorDigest: "sha256:abc",
};

const run = async (
  name: AgentRuntimeHealthCheckName,
  options: AgentRuntimeHealthOptions = {},
) => {
  const check = createAgentRuntimeHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const scripted = (...steps: AgentTransition[]) => ({
  next: async () =>
    steps.shift() ?? { type: "complete" as const, output: null },
});

describe("agent runtime health", () => {
  test("names its checks, all for the team; backlog only with a store", () => {
    expect(createAgentRuntimeHealthChecks().map((check) => check.name)).toEqual(
      [
        "agent_runtime_store",
        "agent_runtime_driver",
        "agent_runtime_effects",
        "agent_runtime_events",
        "agent_runtime_leases",
      ],
    );
    const checks = createAgentRuntimeHealthChecks({
      store: createMemoryAgentRuntimeStore(),
    });
    expect(checks.at(-1)?.name).toBe("agent_runtime_backlog");
    expect(checks.every((check) => check.describe?.audience === "team")).toBe(
      true,
    );
  });

  test("a run records the store, driver, effects, events and leases", async () => {
    const runtime = createAgentRuntime({
      driverSpend: () => ({ kind: "no-cost" }),
      driver: scripted({
        type: "effect",
        name: "email.send",
        input: {},
        idempotencyKey: "one",
      }),
      effects: {
        durable: true,
        cancel: async () => {},
        lookup: async () => {
          throw Error();
        },
        submit: async () => "sent",
      },
      onEvent: () => {},
      store: Object.freeze(createMemoryAgentRuntimeStore()),
    });
    await runtime.start({ actor, agent, goal: "g", input: {} });
    expect((await runtime.workOne("worker-1"))?.status).toBe("completed");
    for (const name of [
      "agent_runtime_store",
      "agent_runtime_driver",
      "agent_runtime_effects",
      "agent_runtime_events",
      "agent_runtime_leases",
    ] as const)
      expect(await run(name)).toMatchObject({ status: "pass" });
    expect((await run("agent_runtime_effects")).observed).toMatchObject({
      failures: 0,
    });
  });

  test("a deferred effect and a run out of budget don't count", async () => {
    const runtime = createAgentRuntime({
      driverSpend: () => ({ kind: "no-cost" }),
      driver: scripted({
        type: "effect",
        name: "pay",
        input: {},
        idempotencyKey: "pay-1",
      }),
      effects: {
        durable: true,
        cancel: async () => {},
        lookup: async () => {
          throw Error();
        },
        submit: async () => {
          throw new AgentEffectDeferredError(
            new Date(Date.now() + 60_000).toISOString(),
          );
        },
      },
      store: createMemoryAgentRuntimeStore(),
    });
    await runtime.start({ actor, agent, goal: "g", input: {} });
    expect((await runtime.workOne("worker-1"))?.status).toBe("waiting");
    const broke = createAgentRuntime({
      driverSpend: () => ({ kind: "no-cost" }),
      driver: scripted({
        type: "effect",
        name: "pay",
        input: {},
        idempotencyKey: "pay-2",
        usage: { costMicros: 100 },
      }),
      effects: {
        durable: true,
        cancel: async () => {},
        lookup: async () => {
          throw Error();
        },
        submit: async () => undefined,
      },
      store: createMemoryAgentRuntimeStore(),
    });
    await broke.start({
      actor,
      agent,
      budget: { costMicros: 10 },
      goal: "g",
      input: {},
    });
    expect((await broke.workOne("worker-1"))?.status).toBe("failed");
    for (const name of [
      "agent_runtime_effects",
      "agent_runtime_store",
    ] as const)
      expect((await run(name)).observed).toMatchObject({ failures: 0 });
  });

  test("a failing driver fails after three in a row", async () => {
    const runtime = createAgentRuntime({
      driverSpend: () => ({ kind: "no-cost" }),
      driver: {
        next: async () => {
          throw Object.assign(new Error("upstream"), { status: 503 });
        },
      },
      effects: {
        durable: true,
        cancel: async () => {},
        lookup: async () => {
          throw Error();
        },
        submit: async () => undefined,
      },
      store: createMemoryAgentRuntimeStore(),
      leaseMs: 1000,
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await runtime.start({ actor, agent, goal: "g", input: {} });
      await expect(runtime.workOne(`worker-${attempt}`)).rejects.toThrow();
    }
    expect(await run("agent_runtime_driver")).toMatchObject({
      message: "The agent driver failed 3 times in a row: it can't be reached",
      status: "fail",
    });
  });

  test("a model call that outlasts the lease keeps it, so no other worker repeats the run", async () => {
    const store = createMemoryAgentRuntimeStore();
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const executed: string[] = [];
    const runtime = createAgentRuntime({
      driverSpend: () => ({ kind: "no-cost" }),
      driver: {
        next: async ({ steps }) => {
          if (steps.length > 0) return { type: "complete", output: null };
          await slow;
          return {
            type: "effect",
            name: "email.send",
            input: {},
            idempotencyKey: "once",
          };
        },
      },
      effects: {
        durable: true,
        cancel: async () => {},
        lookup: async () => {
          throw Error();
        },
        submit: async ({ idempotencyKey }) => {
          executed.push(idempotencyKey);
        },
      },
      leaseMs: 60,
      store,
    });
    await runtime.start({ actor, agent, goal: "g", input: {} });
    const first = runtime.workOne("worker-1");
    await Bun.sleep(150);
    // Without renewal the 60 ms lease would have expired twice over.
    expect(await runtime.workOne("worker-2")).toBeUndefined();
    release();
    expect((await first)?.status).toBe("completed");
    expect(executed).toEqual(["once"]);
    expect(await run("agent_runtime_leases")).toMatchObject({
      status: "pass",
    });
  });

  test("a run cancelled while its worker was gone is claimed and cancelled", async () => {
    const store = createMemoryAgentRuntimeStore();
    let clock = 1_000_000;
    const runtime = createAgentRuntime({
      driverSpend: () => ({ kind: "no-cost" }),
      driver: scripted(),
      effects: {
        durable: true,
        cancel: async () => {},
        lookup: async () => {
          throw Error();
        },
        submit: async () => undefined,
      },
      leaseMs: 1_000,
      now: () => clock,
      store,
    });
    const started = await runtime.start({ actor, agent, goal: "g", input: {} });
    // A worker claims the run, then dies without a word.
    await store.claimDue({
      leaseExpiresAt: new Date(clock + 1_000).toISOString(),
      now: new Date(clock).toISOString(),
      workerId: "gone",
    });
    await runtime.cancel(started.id, actor);
    clock += 5_000;
    expect((await runtime.workOne("worker-2"))?.status).toBe("cancelled");
  });

  test("backlog warns about due runs no worker takes", async () => {
    const store = createMemoryAgentRuntimeStore();
    const runtime = createAgentRuntime({
      driverSpend: () => ({ kind: "no-cost" }),
      driver: scripted(),
      effects: {
        durable: true,
        cancel: async () => {},
        lookup: async () => {
          throw Error();
        },
        submit: async () => undefined,
      },
      store,
    });
    await runtime.start({ actor, agent, goal: "g", input: {} });
    expect(await run("agent_runtime_backlog", { store })).toMatchObject({
      status: "pass",
    });
    expect(
      await run("agent_runtime_backlog", {
        now: () => Date.now() + 10 * 60_000,
        store,
      }),
    ).toMatchObject({
      message:
        "1 run has been due for more than 5 min without a worker taking it",
      observed: { queued: 1 },
      status: "warn",
    });
    const unreadable: Pick<AgentRuntimeStore, "listRuns"> = {
      listRuns: async () => {
        throw new Error("connection refused");
      },
    };
    expect(
      await run("agent_runtime_backlog", { store: unreadable }),
    ).toMatchObject({ status: "warn" });
  });
});
