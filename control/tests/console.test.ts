import { grant } from "./grant";
import { describe, expect, test } from "bun:test";
import {
  createAgentControlConsoleHandler,
  createMemoryOperationStore,
  type AgentControlSnapshot,
} from "../src";

const snapshot: AgentControlSnapshot = {
  agents: [
    { id: "agent-1", status: "active", secret: "must-not-leak" } as never,
  ],
  approvals: [
    {
      action: "wallet.transfer",
      agentId: "agent-1",
      id: "approval-1",
      requestedAt: "2026-07-16T00:00:00.000Z",
      summary: "Transfer $5",
    },
  ],
  delegations: [],
  memories: [],
  reputations: [],
  runs: [],
};

describe("agent control console", () => {
  test("serves a CSP-hardened authenticated console and safe snapshot", async () => {
    const handler = createAgentControlConsoleHandler({
      authorize: () => ({
        id: "operator",
        tenantId: "tenant",
        scopes: ["agents:read"],
      }),
      data: {
        decideApproval: async () => ({}),
        snapshot: async () => snapshot,
      },
      authorizeMutation: grant(createMemoryOperationStore()),
    });
    const response = await handler(
      new Request("https://example.test/agent-control"),
    );
    expect(response?.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(await response?.text()).toContain("AbsoluteJS Agent Control");
    const api = await handler(
      new Request("https://example.test/agent-control/api/snapshot"),
    );
    const safe = (await api?.json()) as AgentControlSnapshot;
    expect(safe.agents[0]).toEqual({ id: "agent-1", status: "active" });
    expect(JSON.stringify(safe)).not.toContain("must-not-leak");
  });

  test("requires scope and same-origin intent for approval decisions", async () => {
    let decisions = 0;
    const make = (scopes: string[]) =>
      createAgentControlConsoleHandler({
        authorize: () => ({ id: "operator", tenantId: "tenant", scopes }),
        data: {
          decideApproval: async (input) => {
            decisions += 1;
            return input;
          },
          snapshot: async () => snapshot,
        },
        authorizeMutation: grant(createMemoryOperationStore()),
      });
    const request = (headers: HeadersInit) =>
      new Request(
        "https://example.test/agent-control/api/approvals/approval-1/approve",
        {
          body: JSON.stringify({ reason: "reviewed" }),
          headers: { "content-type": "application/json", ...headers },
          method: "POST",
        },
      );
    expect((await make(["agents:read"])(request({})))?.status).toBe(403);
    const handler = make(["agents:read", "agents:approve"]);
    expect((await handler(request({ "idempotency-key": "one" })))?.status).toBe(
      403,
    );
    const headers = {
      "idempotency-key": "one",
      origin: "https://example.test",
      "x-agent-control-intent": "mutate",
    };
    expect((await handler(request(headers)))?.status).toBe(200);
    expect((await handler(request(headers)))?.status).toBe(200);
    expect(decisions).toBe(1);
  });
});

test("run cancellation and reviewed decisions bind the operator, evidence and exact action", async () => {
  let calls = 0,
    active = true;
  const handler = createAgentControlConsoleHandler({
    authorize: () => ({
      tenantId: "t",
      id: "op",
      scopes: active ? ["agents:cancel", "agents:resolve"] : [],
    }),
    authorizeMutation: grant(createMemoryOperationStore()),
    data: {
      async snapshot() {
        throw Error();
      },
      async decideApproval() {
        throw Error();
      },
      async decideRun(input) {
        expect(input.operator.tenantId).toBe("t");
        expect(input.idempotencyKey).toBeString();
        calls++;
        return { status: "pending" };
      },
    },
  });
  const send = async (action: string, body: unknown, key = action) =>
    handler(
      new Request("https://host/agent-control/api/runs/r/" + action, {
        method: "POST",
        headers: {
          origin: "https://host",
          "x-agent-control-intent": "mutate",
          "idempotency-key": key,
        },
        body: JSON.stringify(body),
      }),
    );
  const data = { reason: "stop", evidence: "case" };
  expect((await send("cancel", data))?.status).toBe(200);
  expect((await send("cancel", data))?.status).toBe(200);
  expect((await send("cancel", { ...data, reason: "other" }))?.status).toBe(
    409,
  );
  expect((await send("resolve", data))?.status).toBe(400);
  expect(
    (await send("resolve", { ...data, resolution: "confirmed_not_applied" }))
      ?.status,
  ).toBe(200);
  active = false;
  expect((await send("cancel", data))?.status).toBe(403);
  expect(calls).toBe(2);
});
test("expired legacy claims never permit a second live operation", async () => {
  const store = createMemoryOperationStore();
  expect((await store.claim("id", "d", 0, 1)).acquired).toBe(true);
  expect((await store.claim("id", "d", 200, 1)).acquired).toBe(false);
});
