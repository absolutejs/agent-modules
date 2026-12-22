import { grant } from "./grant";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  createAgentControlPlane,
  createMemoryAgentControlStore,
} from "@absolutejs/agency";
import {
  createAgentControlConsoleHandler,
  createAgentControlHandler,
  createMemoryAgentPlaygroundPlanStore,
  createAgentPlaygroundHandler,
  createMemoryOperationStore,
  type OperationStore,
} from "../src";
import {
  type AgentControlHealthCheckName,
  clearAgentControlHealthLog,
  createAgentControlHealthChecks,
} from "../src/health";

const run = async (name: AgentControlHealthCheckName) => {
  const check = createAgentControlHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};
const refused = async (): Promise<never> => {
  throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
};
const mutation = {
  origin: "https://example.test",
  "x-agent-control-intent": "mutate",
};

beforeEach(() => clearAgentControlHealthLog());
afterEach(() => clearAgentControlHealthLog());

const revoker = (operations: OperationStore) =>
  createAgentControlHandler({
    authorize: () => ({
      id: "operator",
      tenantId: "tenant",
      scopes: ["agents:revoke"],
    }),
    control: createAgentControlPlane({
      sources: [],
      store: createMemoryAgentControlStore(),
    }),
    authorizeMutation: grant(operations),
  });
const revoke = (
  handler: ReturnType<typeof revoker>,
  operationId: string,
  reason = "incident",
) =>
  handler(
    new Request("https://example.test/agent-control/agents/agent-1/revoke", {
      body: JSON.stringify({ operationId, reason }),
      headers: mutation,
      method: "POST",
    }),
  );

test("names its checks", () => {
  expect(createAgentControlHealthChecks().map((check) => check.name)).toEqual([
    "agent_control_operations",
    "agent_control_console",
    "agent_control_playground",
  ]);
});

test("an operation store that keeps failing fails, keyed by method", async () => {
  const handler = revoker({ claim: refused, complete: refused });
  for (const id of ["a", "b", "c"]) await revoke(handler, id);
  expect(await run("agent_control_operations")).toMatchObject({
    observed: {
      failing: expect.arrayContaining([
        "operations.claim",
        "operations.execute",
      ]),
    },
    status: "fail",
  });
});

test("a reused operation id is a refusal, not a failure", async () => {
  const handler = revoker(createMemoryOperationStore());
  expect((await revoke(handler, "op"))?.status).toBe(200);
  for (const reason of ["one", "two", "three"])
    expect((await revoke(handler, "op", reason))?.status).toBe(409);
  expect((await run("agent_control_operations")).status).toBe("pass");
});

test("a completion that lost its lease counts as a conflict", async () => {
  const memory = createMemoryOperationStore();
  const handler = revoker({
    claim: memory.claim,
    complete: async () => false,
  });
  for (const id of ["a", "b", "c"])
    await revoke(handler, id).catch(() => undefined);
  expect(await run("agent_control_operations")).toMatchObject({
    observed: {
      failing: expect.arrayContaining([
        "operations.complete",
        "operations.execute",
      ]),
    },
    status: "fail",
  });
});

test("console data that keeps failing degrades the console", async () => {
  const handler = createAgentControlConsoleHandler({
    authorize: () => ({
      id: "operator",
      tenantId: "tenant",
      scopes: ["agents:read"],
    }),
    data: { decideApproval: refused, snapshot: refused },
    authorizeMutation: grant(createMemoryOperationStore()),
  });
  for (let index = 0; index < 3; index += 1)
    await handler(
      new Request("https://example.test/agent-control/api/snapshot"),
    ).catch(() => undefined);
  const result = await run("agent_control_console");
  expect(result.status).toBe("fail");
  expect(
    createAgentControlHealthChecks().find(
      (check) => check.name === "agent_control_console",
    )?.describe?.impact,
  ).toBe("degraded");
});

test("a playground adapter that keeps failing degrades the playground", async () => {
  const handler = createAgentPlaygroundHandler({
    adapter: { catalog: refused, execute: refused, plan: refused },
    authorize: () => ({
      id: "operator",
      tenantId: "tenant",
      scopes: ["agents:read"],
    }),
    authorizeMutation: grant(createMemoryOperationStore()),
    plans: createMemoryAgentPlaygroundPlanStore(),
  });
  for (let index = 0; index < 3; index += 1)
    await handler(
      new Request("https://example.test/agent-playground/api/catalog"),
    ).catch(() => undefined);
  expect(await run("agent_control_playground")).toMatchObject({
    observed: { failing: ["adapter.catalog"] },
    status: "fail",
  });
});
