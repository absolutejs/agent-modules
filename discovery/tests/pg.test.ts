import { test, expect } from "bun:test";
import { SQL } from "bun";
import {
  createPostgresAgentRegistry,
  createAgentRegistry,
  signAgentDocument,
  ABSOLUTE_AGENT_SCHEMA,
  agentDiscoveryPostgresSchemaSql,
  migrateAgentDiscovery,
  type DiscoverySqlClient,
  type AgentDiscoveryDocument,
} from "../src";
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
const url = process.env.DISCOVERY_TEST_DATABASE_URL;
test.skipIf(!url)(
  "offline reviewed import, rollback, concurrent revisions and durable tombstones",
  async () => {
    const db = new SQL({ url: url!, max: 5 });
    const query =
      (pg: typeof db) =>
      async <T>(q: string, params: readonly unknown[] = []) => ({
        rows: [...(await pg.unsafe(q, [...params]))] as T[],
      });
    const client = {
      query: query(db),
      transaction: <T>(fn: (tx: DiscoverySqlClient) => Promise<T>) =>
        db.begin((tx) => fn({ query: query(tx as typeof db) })),
    };
    const store = createPostgresAgentRegistry({ client });
    const review = {
      operator: "operator",
      reason: "reviewed",
      evidence: "ticket",
    };
    try {
      await db
        .unsafe(await Bun.file(import.meta.dir + "/legacy.sql").text())
        .simple();
      const signed = await signAgentDocument(document, signer);
      await db.unsafe(
        "INSERT INTO agent_discovery.agents VALUES ($1,$2::text::jsonb,true,'',now(),now(),'2026-07-15T00:00:00Z')",
        [
          document.id,
          JSON.stringify({
            signed,
            firstSeenAt: document.createdAt,
            lastSeenAt: document.updatedAt,
            verified: true,
          }),
        ],
      );
      await db.unsafe(agentDiscoveryPostgresSchemaSql()).simple();
      await expect(store.get(document.id)).rejects.toThrow("review");
      expect(await migrateAgentDiscovery({ client, review })).toBe(1);
      const create = () =>
        createAgentRegistry({
          store: createPostgresAgentRegistry({ client }),
          verifier,
          authorize: () => true,
          maxSignatureAgeMs: 60000,
        });
      const a = create(),
        b = create();
      expect(await a.get(document.id)).toBeUndefined();
      await expect(a.publish(signed)).rejects.toThrow();
      await a.publish(signed, review);
      expect((await b.search({})).results.length).toBe(1);
      const updates = await Promise.all(
        ["first", "second"].map((name) =>
          signAgentDocument(
            { ...document, name, updatedAt: "2026-07-16T00:00:00.000Z" },
            signer,
          ),
        ),
      );
      expect(
        (
          await Promise.allSettled([
            a.publish(updates[0]!),
            b.publish(updates[1]!),
          ])
        ).filter((x) => x.status === "fulfilled"),
      ).toHaveLength(1);
      await expect(a.publish(signed)).rejects.toThrow();
      await b.remove(document.id, review);
      expect(await create().get(document.id)).toBeUndefined();
      expect((await store.get(document.id))?.state).toBe("removed");
      expect(
        (await db.unsafe("SELECT * FROM agent_discovery.history")).length,
      ).toBe(3);
    } finally {
      await db.close();
    }
  },
  30000,
);
