import { expect, test } from "bun:test";
import {
  agentSandboxPostgresSchemaSql,
  createPostgresAgentSandboxOperationStore,
  sandboxBinding,
  type AgentSandboxResult,
} from "../src";
import { transactionClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl =
  process.env.SANDBOX_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const namespace = { prefix: "app_sandbox" };

test.skipIf(!databaseUrl)(
  "an app that may not create schemas keeps its tables under a prefix",
  () =>
    withTenantDatabase(databaseUrl!, async (sql) => {
      const schema = agentSandboxPostgresSchemaSql(namespace);
      expect(schema).not.toContain("CREATE SCHEMA");
      await sql.unsafe(schema);
      await sql.unsafe(schema);
      const results = new Map<string, AgentSandboxResult>();
      const store = createPostgresAgentSandboxOperationStore({
        client: transactionClientOf(sql),
        results: {
          load: async (key) => results.get(key)!,
          save: async (key, value) => {
            results.set(key, value);
          },
        },
        schema: namespace,
      });
      const scope = {
        actor: { agentId: "agent", tenantId: "tenant", userId: "user" },
        agent: {
          descriptorDigest: "signed",
          descriptorId: "agent",
          descriptorVersion: "1",
        },
        runId: "run",
      };
      const now = Date.now();
      const bind = (requestId: string) =>
        sandboxBinding(
          {
            capabilities: [
              {
                id: "api",
                kind: "http",
                maxUses: 1,
                methods: ["POST"],
                origins: ["https://example.org"],
                pathPrefixes: ["/api"],
              },
            ],
            expiresAt: new Date(now + 300_000).toISOString(),
            id: "grant",
            issuedAt: new Date(now - 10_000).toISOString(),
            issuer: "host",
            ...scope,
          },
          {
            capabilityId: "api",
            kind: "http",
            method: "POST",
            requestId,
            url: "https://example.org/api",
          },
          scope,
        );
      const first = bind("one");
      await store.begin(first);
      await store.begin(first);
      expect(await store.active(first)).toBe(true);
      await expect(store.begin(bind("two"))).rejects.toThrow("use limit");
      await store.revoke("grant", "tenant", "person", "finished");
      expect(await store.active(first)).toBe(false);
    }),
  30000,
);
