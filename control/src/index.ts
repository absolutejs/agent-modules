import { tablesOf, type AgentControlTables } from "./tables";
import {
  valid,
  mutate,
  readMutation,
  type AuthorizeMutation,
} from "./mutations";
export type { ControlMutation, AuthorizeMutation } from "./mutations";
import type { AgentControlPlane } from "@absolutejs/agency";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  bigint,
  customType,
  pgSchema,
  pgTable,
  text,
  type PgAsyncDatabase,
} from "drizzle-orm/pg-core";

export * from "./console";
export * from "./playground";
export { watchOperationStore } from "./watchOperations";

export type Operator = {
  tenantId: string;
  id: string;
  scopes: readonly string[];
};
export type OperationRecord = {
  digest: string;
  key: string;
  leaseUntil: number;
  response?: unknown;
};
export type OperationStore = {
  claim: (
    key: string,
    digest: string,
    now: number,
    leaseMs: number,
  ) => Promise<{ acquired: boolean; response?: unknown }>;
  complete: (
    key: string,
    digest: string,
    response: unknown,
  ) => Promise<boolean>;
};
export const createMemoryOperationStore = (): OperationStore => {
  const rows = new Map<string, OperationRecord>();
  return {
    claim: async (key, digest, now, leaseMs) => {
      const row = rows.get(key);
      if (row?.digest !== undefined && row.digest !== digest)
        throw new Error("Idempotency key reused with different input");
      if (row?.response !== undefined)
        return { acquired: false, response: structuredClone(row.response) };
      if (row) return { acquired: false };
      rows.set(key, { digest, key, leaseUntil: now + leaseMs });
      return { acquired: true };
    },
    complete: async (key, digest, response) => {
      const row = rows.get(key);
      if (!row || row.response !== undefined || row.digest !== digest)
        return false;
      rows.set(key, { ...row, response: structuredClone(response) });
      return true;
    },
  };
};
type AnyPgDatabase = PgAsyncDatabase<any, any>;
const portableJsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  fromDriver: (value) =>
    typeof value === "string" ? JSON.parse(value) : value,
  toDriver: (value) => JSON.stringify(value),
});
const encodedJsonb = <Value>(value: Value) =>
  sql<Value>`${JSON.stringify(value)}::text::jsonb`;
export const agentControlDrizzleSchema = (
  namespace: AgentControlTables = "agent_control",
) => {
  const { own, schema } = tablesOf(namespace);
  const table = (schema ? pgSchema(schema).table : pgTable) as typeof pgTable;
  const operations = table(`${own}operations`, {
    digest: text().notNull(),
    lease_until: bigint({ mode: "number" }).notNull(),
    operation_key: text().primaryKey(),
    response: portableJsonb(),
  });
  return { operations };
};
export const createDrizzleOperationStore = <DB extends AnyPgDatabase>(
  db: DB,
  options: { namespace?: AgentControlTables } = {},
): OperationStore => {
  const { operations } = agentControlDrizzleSchema(options.namespace);
  return {
    claim: async (key, digest, now, leaseMs) => {
      const [claimed] = await db
        .insert(operations)
        .values({
          digest,
          lease_until: now + leaseMs,
          operation_key: key,
        })
        .onConflictDoNothing()
        .returning({ response: operations.response });
      if (claimed)
        return {
          acquired: claimed.response === null || claimed.response === undefined,
        };
      const [existing] = await db
        .select({ digest: operations.digest, response: operations.response })
        .from(operations)
        .where(eq(operations.operation_key, key))
        .limit(1);
      if (existing?.digest !== undefined && existing.digest !== digest)
        throw new Error("Idempotency key reused with different input");
      return {
        acquired: false,
        ...(existing?.response === null || existing?.response === undefined
          ? {}
          : { response: existing.response }),
      };
    },
    complete: async (key, digest, response) =>
      (
        await db
          .update(operations)
          .set({ response: encodedJsonb(response) })
          .where(
            and(
              eq(operations.operation_key, key),
              eq(operations.digest, digest),
              isNull(operations.response),
            ),
          )
          .returning({ id: operations.operation_key })
      ).length === 1,
  };
};
export const createAgentControlHandler =
  ({
    authorize,
    basePath = "/agent-control",
    control,
    authorizeMutation,
  }: {
    authorize: (
      request: Request,
    ) => Promise<Operator | undefined> | Operator | undefined;
    basePath?: string;
    control: AgentControlPlane;
    authorizeMutation: AuthorizeMutation;
  }) =>
  async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${basePath}/agents/`)) return null;
    const operator = await authorize(request);
    if (!operator || !valid(operator.tenantId) || !valid(operator.id))
      return new Response("Unauthorized", { status: 401 });
    const rest = url.pathname.slice(`${basePath}/agents/`.length).split("/");
    const agentId = decodeURIComponent(rest[0] ?? "");
    const action = rest[1];
    const required =
      request.method === "GET"
        ? "agents:read"
        : action === "restore"
          ? "agents:restore"
          : "agents:revoke";
    if (!operator.scopes.includes(required))
      return new Response("Forbidden", { status: 403 });
    if (request.method === "GET" && !action)
      return Response.json(await control.inventory(agentId));
    if (
      request.method !== "POST" ||
      (action !== "revoke" && action !== "restore")
    )
      return new Response(null, { status: 405 });
    if (
      request.headers.get("origin") !== url.origin ||
      request.headers.get("x-agent-control-intent") !== "mutate"
    )
      return new Response("Cross-site mutation denied", { status: 403 });
    const body = await readMutation(request);
    if (
      !valid(body?.operationId, 200) ||
      !valid(body?.reason, 1000) ||
      rest.length !== 2
    )
      return new Response("Invalid operation", { status: 400 });
    return mutate(
      { authorize, authorizeMutation },
      request,
      required,
      {
        action,
        target: agentId,
        operationId: body.operationId,
        input: { reason: body.reason },
        operator,
      },
      async () => {
        const response =
          action === "revoke"
            ? await control.revoke({
                activatedBy: operator.id,
                agentId,
                reason: body.reason,
              })
            : (await control.restore(agentId),
              { agentId, restored: true, restoredBy: operator.id });
        return response;
      },
    );
  };
export type ControlSqlResult<Row> = { rows: ReadonlyArray<Row> };
export type ControlSqlClient = {
  query: <Row = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ) => Promise<ControlSqlResult<Row>>;
};
export const agentControlPostgresSchemaSql = (
  namespace: AgentControlTables = "agent_control",
) => {
  const { at, create } = tablesOf(namespace);
  return `${create} CREATE TABLE IF NOT EXISTS ${at}operations (operation_key text PRIMARY KEY, digest text NOT NULL, lease_until bigint NOT NULL, response jsonb);`;
};
export const createPostgresOperationStore = ({
  client,
  namespace = "agent_control",
}: {
  client: ControlSqlClient;
  namespace?: AgentControlTables;
}): OperationStore => {
  const { at } = tablesOf(namespace);
  return {
    claim: async (key, digest, now, leaseMs) => {
      const result = await client.query<{ digest: string; response: unknown }>(
        `INSERT INTO ${at}operations (operation_key,digest,lease_until) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING digest,response`,
        [key, digest, now + leaseMs],
      );
      const row = result.rows[0];
      if (!row) {
        const existing = (
          await client.query<{ digest: string; response: unknown }>(
            `SELECT digest,response FROM ${at}operations WHERE operation_key=$1`,
            [key],
          )
        ).rows[0];
        if (existing?.digest !== undefined && existing.digest !== digest)
          throw new Error("Idempotency key reused with different input");
        return {
          acquired: false,
          ...(existing?.response === null || existing?.response === undefined
            ? {}
            : { response: existing.response }),
        };
      }
      return { acquired: row.response === null || row.response === undefined };
    },
    complete: async (key, digest, response) =>
      (
        await client.query(
          `UPDATE ${at}operations SET response=$3::jsonb WHERE operation_key=$1 AND digest=$2 AND response IS NULL RETURNING operation_key`,
          [key, digest, JSON.stringify(response)],
        )
      ).rows.length === 1,
  };
};
export type { AgentControlTables } from "./tables";
