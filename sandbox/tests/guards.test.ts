import { expect, test } from "bun:test";
import {
  createMemoryAgentSandboxOperationStore,
  createAgentSandbox,
  createFetchAgentSandboxAdapter,
  sandboxBinding,
  type AgentCapabilityGrant,
  type AgentSandboxAction,
} from "../src";

const scope = {
  runId: "run",
  agent: {
    descriptorDigest: "signed",
    descriptorVersion: "1",
    descriptorId: "agent",
  },
  actor: { tenantId: "tenant", userId: "user", agentId: "a" },
};
const http = {
  id: "api",
  kind: "http" as const,
  origins: ["https://example.org"],
  methods: ["POST"],
  pathPrefixes: ["/api"],
  maxUses: 2,
  credentialBindings: { authorization: ["token"] },
  maxResponseBytes: 1024,
};
const grant: AgentCapabilityGrant = {
  id: "grant",
  ...scope,
  issuer: "issuer",
  issuedAt: new Date(Date.now() - 10000).toISOString(),
  expiresAt: new Date(Date.now() + 300000).toISOString(),
  capabilities: [http],
};
const action = {
  kind: "http" as const,
  capabilityId: "api",
  requestId: "read",
  method: "POST",
  url: "https://example.org/api",
  body: "test",
  credentials: { authorization: "token" },
};
function host() {
  return {
    mode: "synthetic" as const,
    scope,
    store: createMemoryAgentSandboxOperationStore(),
    adapters: { http: { execute: async () => ({ ok: true }) } },
    verifyGrant: () => true,
    checkActive: async () => true,
    authorize: async () => ({
      kind: "no-cost" as const,
      authorizationId: crypto.randomUUID(),
      expiresAt: Date.now() + 60000,
    }),
    project: (x: unknown) => x,
    resolveCredential: async () => "synthetic-value",
  };
}
test("identity, grant, time, action and recorded result remain bound", async () => {
  const opts = host(),
    s = createAgentSandbox(opts);
  const first = await s.execute({ grant, action });
  expect(await s.execute({ grant, action })).toEqual(first);
  for (const request of [
    { grant, action: { ...action, body: "changed" } },
    { grant: { ...grant, actor: { ...scope.actor, userId: "other" } }, action },
    { grant: { ...grant, capabilities: [{ ...http, maxUses: 50 }] }, action },
    { grant: { ...grant, capabilities: [http, http] }, action },
    { grant: { ...grant, issuedAt: grant.expiresAt }, action },
  ])
    await expect(s.execute(request)).rejects.toThrow();
  await opts.store.revoke(grant.id, "tenant", "operator", "invalidated");
  await expect(s.execute({ grant, action })).rejects.toThrow();
  expect(() => createAgentSandbox({ ...host(), mode: "production" })).toThrow();
});
test("snapshot inputs before awaiting authorization", async () => {
  const req = structuredClone({ grant, action });
  const s = createAgentSandbox({
    ...host(),
    adapters: { http: { execute: async ({ action }) => action } },
  });
  const result = s.execute(req);
  req.action.url = "https://other.example";
  expect((await result).output).toEqual(action);
});
test("pinned HTTP cancels oversized responses, prevents credential echo and checks expiry before dispatch", async () => {
  for (const kind of ["expiry", "echo", "oversize", "revoke"]) {
    let clock = Date.now(),
      sent = 0,
      read = 0,
      cancelled = false;
    const opts = host();
    const s = createAgentSandbox({
      ...opts,
      now: () => clock,
      resolveCredential: async () => {
        if (kind === "expiry") clock = Date.parse(grant.expiresAt) + 1;
        if (kind === "revoke")
          await opts.store.revoke(grant.id, "tenant", "op", "expired");
        return "Bearer synthetic";
      },
      adapters: {
        http: createFetchAgentSandboxAdapter({
          fixtures: {
            resolver: async () => ["8.8.8.8"],
            transport: async (req) => {
              sent++;
              if (kind === "echo")
                return new Response(req.headers.get("authorization"));
              return new Response(
                new ReadableStream({
                  pull(c) {
                    if (read++ >= 8) return c.close();
                    c.enqueue(new Uint8Array(2048));
                  },
                  cancel() {
                    cancelled = true;
                  },
                }),
              );
            },
          },
        }),
      },
    });
    await expect(s.execute({ grant, action })).rejects.toThrow(
      "Sandbox action denied",
    );
    expect(sent).toBe(["expiry", "revoke"].includes(kind) ? 0 : 1);
    if (kind === "oversize") {
      expect(read).toBeLessThan(8);
      expect(cancelled).toBe(true);
    }
  }
});
test("uncertain effects need reviewed no-effect and new authorization", async () => {
  const opts = host();
  let authorizationId = "initial",
    calls = 0;
  const s = createAgentSandbox({
    ...opts,
    authorize: async () => ({ ...(await opts.authorize()), authorizationId }),
    adapters: {
      http: {
        execute: async () => {
          if (!calls++) throw Error("internal fixture");
          return "ok";
        },
      },
    },
  });
  const b = sandboxBinding(grant, action, scope),
    ledger = opts.store.ledger(b);
  for (let i = 0; i < 2; i++)
    await expect(s.execute({ grant, action })).rejects.toThrow(
      "Sandbox action denied",
    );
  await ledger.resolve({
    actor: "admin",
    evidence: "verified",
    businessKey: b.businessKey,
    reviewId: (await ledger.pending())[0]!.reviewId,
    reason: "not sent",
    decision: "no-effect",
  });
  await expect(s.execute({ grant, action })).rejects.toThrow();
  expect(calls).toBe(1);
  authorizationId = "renewed";
  expect((await s.execute({ grant, action })).output).toBe("ok");
});
test("active revocation aborts and late evidence stays protected", async () => {
  let enabled = true,
    aborted = false;
  const s = createAgentSandbox({
    ...host(),
    checkActive: async () => enabled,
    adapters: {
      http: {
        execute: async ({ signal }) => {
          enabled = false;
          await new Promise((resolve) =>
            signal.addEventListener("abort", () => {
              aborted = true;
              resolve(null);
            }),
          );
          return "late";
        },
      },
    },
  });
  await expect(s.execute({ grant, action })).rejects.toThrow();
  expect(aborted).toBe(true);
});
