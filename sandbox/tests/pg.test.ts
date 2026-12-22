import { test, expect } from "bun:test";
import { SQL } from "bun";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";
import {
  spendSchemaSql,
  spendCall,
  withSpendRun,
  currentSpendPermit,
  type SpendPolicy,
} from "@absolutejs/billing/spend";
import {
  createAgentSandbox,
  agentSandboxPostgresSchemaSql,
  createPostgresAgentSandboxOperationStore,
  sandboxBinding,
  type AgentSandboxResult,
  type Approval,
} from "../src";
test.skipIf(!process.env.SANDBOX_TEST_DATABASE_URL)(
  "transactional grants, protected receipts, reviewed recovery and one spend per operation",
  async () => {
    const pg = new SQL({ url: process.env.SANDBOX_TEST_DATABASE_URL!, max: 4 });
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
      transaction: (fn) =>
        pg.begin((tx) => fn({ query: query(tx as typeof pg) })),
    };
    const schema = "test";
    try {
      await pg
        .unsafe(
          "CREATE SCHEMA agent_sandbox;CREATE TABLE agent_sandbox.operations(grant_id text);INSERT INTO agent_sandbox.operations VALUES ('legacy');",
        )
        .simple();
      await pg
        .unsafe(agentSandboxPostgresSchemaSql() + spendSchemaSql(schema))
        .simple();
      const objects = new Map<string, AgentSandboxResult>();
      let lost = false;
      const store = () =>
        createPostgresAgentSandboxOperationStore({
          client: {
            transaction: (fn) =>
              pg.begin((tx) => fn({ query: query(tx as typeof pg) })),
          },
          results: {
            save: async (k, v) => {
              objects.set(k, v);
              if (lost) throw Error("lost acknowledgement");
            },
            load: async (k) => objects.get(k)!,
          },
        });
      const scope = {
        runId: "run",
        agent: {
          descriptorDigest: "signed",
          descriptorVersion: "1",
          descriptorId: "agent",
        },
        actor: { tenantId: "tenant", userId: "user", agentId: "a" },
      };
      const grant = {
        id: "g",
        ...scope,
        issuer: "host",
        issuedAt: new Date(Date.now() - 10000).toISOString(),
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        capabilities: [
          {
            id: "api",
            kind: "http" as const,
            origins: ["https://example.org"],
            methods: ["POST"],
            pathPrefixes: ["/api"],
            maxUses: 1,
          },
        ],
      };
      const action = {
        kind: "http" as const,
        capabilityId: "api",
        requestId: "one",
        url: "https://example.org/api",
        method: "POST",
      };
      let calls = 0;
      let auth = "id";
      const make = (
        authorize: () => Promise<Approval> = async () => ({
          kind: "no-cost",
          authorizationId: auth,
          expiresAt: Date.now() + 30000,
        }),
      ) =>
        createAgentSandbox({
          verifyIsolation: async () => true,
          scope,
          store: store(),
          adapters: {
            http: {
              execute: async () => {
                calls++;
                await Bun.sleep(20);
                return "protected-output";
              },
            },
          },
          verifyGrant: () => true,
          checkActive: async () => true,
          authorize,
          project: (x) => x,
          resolveCredential: async () => "",
        });
      await expect(
        make().execute({ grant: { ...grant, id: "legacy" }, action }),
      ).rejects.toThrow();
      const one = () => make().execute({ grant, action });
      const raced = await Promise.allSettled([
        one(),
        one(),
        make().execute({ grant, action: { ...action, requestId: "other" } }),
      ]);
      expect(
        raced.filter((x) => x.status === "fulfilled").length,
      ).toBeGreaterThan(0);
      expect(calls).toBe(1);
      const winner = raced.find((x) => x.status === "fulfilled")!;
      if (winner.status !== "fulfilled") throw Error();
      const win = { ...action, requestId: winner.value.receipt.requestId };
      expect(await make().execute({ grant, action: win })).toEqual(
        winner.value,
      );
      await expect(
        make().execute({ grant, action: { ...win, body: "changed" } }),
      ).rejects.toThrow();
      expect(
        JSON.stringify(
          await pg.unsafe("SELECT * FROM agent_sandbox.requests_v3"),
        ),
      ).not.toContain("protected-output");
      await store().revoke("g", "tenant", "admin", "off");
      await expect(make().execute({ grant, action: win })).rejects.toThrow();
      for (const confirm of [false, true]) {
        const request = {
          grant: { ...grant, id: "failed-" + confirm },
          action,
        };
        auth = crypto.randomUUID();
        lost = true;
        const prev = calls;
        await expect(make().execute(request)).rejects.toThrow();
        lost = false;
        await expect(make().execute(request)).rejects.toThrow();
        expect(calls).toBe(prev + 1);
        const b = sandboxBinding(request.grant, action, scope),
          ledger = store().ledger(b);
        const reviewId = (await ledger.pending()).find(
          (x) => x.event.eventId === b.businessKey,
        )!.reviewId;
        const review = {
          actor: "op",
          businessKey: b.businessKey,
          reviewId,
          reason: "checked",
          evidence: "provider",
        };
        if (confirm)
          await ledger.resolve({
            ...review,
            decision: "confirm",
            result: [...objects.values()].at(-1)!,
          });
        else {
          await ledger.resolve({ ...review, decision: "no-effect" });
          await expect(make().execute(request)).rejects.toThrow();
          auth = crypto.randomUUID();
        }
        expect((await make().execute(request)).output).toBe("protected-output");
        expect(calls).toBe(prev + (confirm ? 1 : 2));
      }
      await createProviderBudget(client, schema).configure({
        scope: "tenant",
        period: "day",
        maxMicros: 100,
        maxRequests: 10,
      });
      for (const outer of [false, true]) {
        const request = { grant: { ...grant, id: "paid-" + outer }, action };
        const b = sandboxBinding(request.grant, action, scope);
        const policy: SpendPolicy = {
          client,
          schema,
          runId: crypto.randomUUID(),
          authorizationId: crypto.randomUUID(),
          scope: "tenant",
          period: "day",
          maxMicros: 10,
          maxRequests: 1,
          approve: async () => ({
            enforced: true,
            maximumMicros: 10,
            requestDigest: b.requestDigest,
          }),
          lookup: async (permit) => ({
            ...permit,
            outcome: "fulfilled",
            actualMicros: 6,
            evidence: "usage",
          }),
        };
        const approval = {
          authorizationId: policy.authorizationId,
          expiresAt: Date.now() + 30000,
        };
        const run = () =>
          make(async () =>
            outer
              ? {
                  ...approval,
                  kind: "execution",
                  permitId: currentSpendPermit()!.id,
                }
              : { ...approval, kind: "paid", policy },
          ).execute(request);
        if (outer)
          await withSpendRun(policy, () =>
            spendCall({ kind: "tool", route: "execution", input: action }, run),
          );
        else expect(await run()).toEqual(await run());
      }
      expect(
        (
          await pg.unsafe("SELECT actual::int AS actual FROM test.attempts")
        ).map((x: { actual: number }) => x.actual),
      ).toEqual([6, 6]);
    } finally {
      await pg.close();
    }
  },
  30000,
);
