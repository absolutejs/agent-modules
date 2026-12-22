import { describe, expect, test } from "bun:test";
import {
  ABSOLUTE_AGENT_PATH,
  ABSOLUTE_AGENT_SCHEMA,
  createAgentDiscoveryHandler,
  createAgentRegistry,
  createAgentRegistryHandler,
  createMemoryAgentRegistry,
  fetchAgentDocument,
  signAgentDocument,
  submitAgentDocument,
  toA2AAgentCard,
  verifyAgentDocument,
  type AgentDiscoveryDocument,
} from "../src";
import {
  type AgentDiscoveryHealthCheckName,
  clearAgentDiscoveryHealthLog,
  createAgentDiscoveryHealthChecks,
} from "../src/health";

const key = new TextEncoder().encode("test-discovery-key");
const signer = {
  algorithm: "HS256",
  keyId: "https://agents.example/keys/1",
  sign: async (payload: Uint8Array) =>
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        await crypto.subtle.importKey(
          "raw",
          key,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        ),
        payload,
      ),
    ),
};
const verifier = {
  verify: async ({
    payload,
    signature,
  }: {
    payload: Uint8Array;
    signature: Uint8Array;
  }) =>
    crypto.subtle.verify(
      "HMAC",
      await crypto.subtle.importKey(
        "raw",
        key,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      ),
      signature,
      payload,
    ),
};
const document: AgentDiscoveryDocument = {
  $schema: ABSOLUTE_AGENT_SCHEMA,
  id: "https://agents.example/.well-known/absolute-agent.json",
  name: "Travel Planner",
  description: "Finds and books policy-compliant travel.",
  version: "1.0.0",
  url: "https://agents.example/travel",
  publisher: {
    id: "https://example.com",
    name: "Example",
    jwksUri: "https://example.com/.well-known/jwks.json",
  },
  capabilities: [
    {
      id: "travel.search",
      title: "Search travel",
      description: "Search flights and hotels",
      tags: ["travel", "flights"],
      effects: ["read"],
    },
  ],
  interfaces: [
    { type: "a2a", url: "https://agents.example/a2a", protocolVersion: "1.0" },
    {
      type: "mcp",
      url: "https://agents.example/mcp",
      protocolVersion: "2025-11-25",
    },
    {
      type: "arazzo",
      url: "https://agents.example/arazzo.yaml",
      protocolVersion: "1.1.0",
    },
    {
      type: "webmcp",
      url: "https://agents.example/app",
      protocolVersion: "2026-07-draft",
    },
  ],
  authentication: {
    schemes: ["oauth2"],
    protectedResourceMetadata:
      "https://agents.example/.well-known/oauth-protected-resource",
  },
  categories: ["travel"],
  tags: ["booking"],
  languages: ["en"],
  paymentProtocols: ["ap2"],
  createdAt: "2026-07-15T00:00:00.000Z",
  updatedAt: "2026-07-15T00:00:00.000Z",
};

describe("agent discovery", () => {
  test("signs, verifies, and detects tampering", async () => {
    const signed = await signAgentDocument(document, signer);
    expect((await verifyAgentDocument(signed, verifier)).ok).toBe(true);
    const tampered = {
      ...signed,
      document: { ...signed.document, name: "Impostor" },
    };
    expect((await verifyAgentDocument(tampered, verifier)).ok).toBe(false);
  });

  test("projects A2A and serves cacheable discovery", async () => {
    const signed = await signAgentDocument(document, signer);
    expect(toA2AAgentCard(document)?.skills[0]?.id).toBe("travel.search");
    const response = await createAgentDiscoveryHandler({ documents: [signed] })(
      new Request(`https://agents.example${ABSOLUTE_AGENT_PATH}`),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBeTruthy();
    expect((await response.json()).document.id).toBe(document.id);
  });

  test("ranks verified capability matches", async () => {
    const signed = await signAgentDocument(document, signer);
    const registry = createAgentRegistry({
      store: createMemoryAgentRegistry(),
      verifier,
      authorize: () => true,
      maxSignatureAgeMs: 60000,
    });
    await registry.publish(signed);
    const result = await registry.search({
      text: "travel flights",
      verifiedOnly: true,
    });
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.verified).toBe(true);
    expect(result.results[0]?.matched).toContain("capability");
  });

  test("exposes searchable registry metadata and denies anonymous publishing by default", async () => {
    const signed = await signAgentDocument(document, signer);
    const registry = createAgentRegistry({
      store: createMemoryAgentRegistry(),
      verifier,
      authorize: () => true,
      maxSignatureAgeMs: 60000,
    });
    await registry.publish(signed);
    const handler = createAgentRegistryHandler({
      registry,
      metadata: {
        name: "Absolute Agent Registry",
        description: "Verified agents",
        searchEndpoint: "https://registry.example/v1/agents",
        submissionEndpoint: "https://registry.example/v1/agents",
        requiresVerifiedSignatures: true,
      },
    });
    const result = await handler(
      new Request("https://registry.example/v1/agents?q=flights"),
    );
    expect(result.status).toBe(200);
    expect((await result.json()).results[0].agent.id).toBe(document.id);
    const denied = await handler(
      new Request("https://registry.example/v1/agents", {
        method: "POST",
        body: JSON.stringify(signed),
      }),
    );
    expect(denied.status).toBe(403);
  });

  test("uses a live schema and rejects credential URLs and oversized metadata", async () => {
    expect(ABSOLUTE_AGENT_SCHEMA).toBe(
      "https://absolutejs.github.io/agents/schemas/agent-discovery/v1.json",
    );
    await expect(
      signAgentDocument(
        {
          ...document,
          publisher: {
            ...document.publisher,
            jwksUri: "https://user:secret@example.com/jwks.json",
          },
        },
        signer,
      ),
    ).rejects.toThrow("without credentials");
    await expect(
      signAgentDocument(
        { ...document, description: "x".repeat(10_001) },
        signer,
      ),
    ).rejects.toThrow("description is invalid");
  });

  test("hardens remote discovery transport and parses the signed envelope", async () => {
    const signed = await signAgentDocument(document, signer);
    const fetcher = async () =>
      new Response(JSON.stringify(signed), {
        headers: { "content-type": "application/json" },
      });
    expect(
      (await fetchAgentDocument({ fetch: fetcher, url: document.id })).document
        .id,
    ).toBe(document.id);
    await expect(
      fetchAgentDocument({
        fetch: fetcher,
        url: "https://user:secret@agents.example/agent.json",
      }),
    ).rejects.toThrow("without credentials");
    await expect(
      fetchAgentDocument({
        fetch: async () =>
          new Response("<html>", {
            headers: { "content-type": "text/html" },
          }),
        url: document.id,
      }),
    ).rejects.toThrow("not JSON");
  });
});

describe("health", () => {
  const run = async (name: AgentDiscoveryHealthCheckName) => {
    const check = createAgentDiscoveryHealthChecks({ graceMs: 0 }).find(
      (entry) => entry.name === name,
    );
    if (!check) throw new Error(`no check ${name}`);
    return check.check();
  };
  const refused = async (): Promise<never> => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
  };
  const thrice = async (work: () => Promise<unknown>) => {
    for (let index = 0; index < 3; index += 1)
      await work().catch(() => undefined);
  };

  test("a registry store that keeps failing fails, keyed by method", async () => {
    clearAgentDiscoveryHealthLog();
    const registry = createAgentRegistry({
      store: { get: refused, list: refused, commit: refused },
      verifier,
      authorize: () => true,
      maxSignatureAgeMs: 60000,
    });
    const signed = await signAgentDocument(document, signer);
    await thrice(() => registry.publish(signed));
    expect(await run("agent_discovery_registry")).toMatchObject({
      observed: { failing: ["store.get"] },
      status: "fail",
    });
  });

  test("a verifier refusing is a decision; one throwing fails", async () => {
    clearAgentDiscoveryHealthLog();
    const signed = await signAgentDocument(document, signer);
    const tampered = {
      ...signed,
      document: { ...signed.document, name: "Impostor" },
    };
    await thrice(() => verifyAgentDocument(tampered, verifier));
    expect((await run("agent_discovery_verifier")).status).toBe("pass");
    await thrice(() => verifyAgentDocument(signed, { verify: refused }));
    expect((await run("agent_discovery_verifier")).status).toBe("fail");
  });

  test("a registry refusing the app's credentials fails at once", async () => {
    clearAgentDiscoveryHealthLog();
    const signed = await signAgentDocument(document, signer);
    await submitAgentDocument({
      document: signed,
      fetch: async () => new Response("no", { status: 401 }),
      registryUrl: "https://registry.example",
    }).catch(() => undefined);
    expect(await run("agent_discovery_submit")).toMatchObject({
      message: expect.stringContaining("credentials"),
      status: "fail",
    });
  });

  test("a remote agent's 404 never counts; its host failing does", async () => {
    clearAgentDiscoveryHealthLog();
    const fetchFrom = (status: number) => () =>
      fetchAgentDocument({
        fetch: async () => new Response("x", { status }),
        url: "https://agents.example/.well-known/absolute-agent.json",
      });
    await thrice(fetchFrom(404));
    expect((await run("agent_discovery_fetch")).observed).toMatchObject({
      failures: 0,
    });
    await thrice(fetchFrom(503));
    expect(await run("agent_discovery_fetch")).toMatchObject({
      message: expect.stringContaining("can't be reached"),
      status: "fail",
    });
  });
});

const approvedReview = {
  operator: "operator",
  reason: "approved",
  evidence: "ticket",
};
test("live gates cover lookup, search, expiry and exact scoped delegation", async () => {
  const signed = await signAgentDocument(document, signer);
  let allowed = true,
    now = Date.now();
  const registry = createAgentRegistry({
    store: createMemoryAgentRegistry(),
    verifier,
    authorize: (x) =>
      allowed &&
      x.document?.publisher.id === document.publisher.id &&
      x.signatures?.[0]?.keyId === signer.keyId,
    maxSignatureAgeMs: 60000,
    now: () => now,
  });
  await registry.publish(signed);
  const delegation = {
    id: document.id,
    version: document.version,
    digest: signed.signatures[0]!.digest,
    scope: { tenantId: "t", userId: "u", agentId: "a", runId: "r" },
    capability: "travel.search",
    endpoint: document.interfaces[0]!.url,
    type: document.interfaces[0]!.type,
  };
  expect((await registry.resolveDelegation(delegation)).revision).toBe(1);
  for (const patch of [
    { endpoint: "https://other.example" },
    { capability: "unknown" },
    { digest: "old" },
  ])
    await expect(
      registry.resolveDelegation({ ...delegation, ...patch }),
    ).rejects.toThrow();
  allowed = false;
  expect(await registry.get(document.id)).toBeUndefined();
  expect((await registry.search({})).results).toEqual([]);
  await expect(registry.resolveDelegation(delegation)).rejects.toThrow();
  allowed = true;
  now += 60001;
  expect(await registry.get(document.id)).toBeUndefined();
});
test("rollback, ownership transfer, removal, restoration and key revocation", async () => {
  let current = true;
  const registry = createAgentRegistry({
    store: createMemoryAgentRegistry(),
    verifier: { verify: async (x) => current && (await verifier.verify(x)) },
    authorize: () => true,
    maxSignatureAgeMs: 60000,
  });
  const signed = await signAgentDocument(document, signer);
  await registry.publish(signed);
  await registry.publish(signed);
  current = false;
  expect(await registry.get(document.id)).toBeUndefined();
  current = true;
  const newer = {
    ...document,
    updatedAt: "2026-07-16T00:00:00.000Z",
    publisher: { ...document.publisher, id: "https://new.example" },
  };
  const next = await signAgentDocument(newer, signer);
  await expect(registry.publish(next)).rejects.toThrow();
  await registry.publish(next, approvedReview);
  await expect(registry.publish(signed, approvedReview)).rejects.toThrow();
  await registry.remove(document.id, approvedReview);
  await expect(registry.publish(next, approvedReview)).rejects.toThrow();
  const restore = await signAgentDocument(
    { ...newer, updatedAt: "2026-07-17T00:00:00.000Z" },
    signer,
  );
  await expect(registry.publish(restore)).rejects.toThrow();
  await registry.publish(restore, approvedReview);
  expect((await registry.get(document.id))?.revision).toBe(4);
});
test("rejects invalid dates, cancels over-budget streams and checks submission acknowledgement", async () => {
  for (const opt of [
    { expiresAt: "invalid" },
    { createdAt: "2099-01-01T00:00:00.000Z" },
  ])
    await expect(signAgentDocument(document, signer, opt)).rejects.toThrow();
  const signed = await signAgentDocument(document, signer);
  let chunks = 0,
    cancelled = false;
  await expect(
    fetchAgentDocument({
      url: document.id,
      maxBytes: 8,
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull(c) {
              c.enqueue(new Uint8Array(8));
              if (++chunks === 10) c.close();
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    }),
  ).rejects.toThrow();
  expect(chunks).toBeLessThan(10);
  expect(cancelled).toBe(true);
  await expect(
    fetchAgentDocument({
      url: document.id,
      timeoutMs: 5,
      fetch: () => new Promise(() => {}),
    }),
  ).rejects.toThrow("deadline");
  await expect(
    submitAgentDocument({
      registryUrl: document.id,
      document: signed,
      fetch: async () => Response.json({ accepted: true, id: "other" }),
    }),
  ).rejects.toThrow("Unconfirmed");
});
