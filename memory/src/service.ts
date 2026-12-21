import type {
  AgentMemoryActor,
  AgentMemoryAuthorizer,
  AgentMemoryCodec,
  AgentMemoryProvenance,
  AgentMemoryRecord,
  AgentMemoryScope,
  AgentMemorySearchIndex,
  AgentMemoryStore,
  StoredAgentMemoryRecord,
} from "./types";
import {
  recordAgentMemoryProblem,
  recordAgentMemorySuccess,
  watchAgentMemoryCalls,
} from "./healthLog";
const identityCodec: AgentMemoryCodec = {
  encode: async (value) => structuredClone(value),
  decode: async (value) => structuredClone(value),
};
const assertScope = (actor: AgentMemoryActor, scope: AgentMemoryScope) => {
  if (actor.tenantId !== scope.tenantId)
    throw new Error("Cross-tenant agent memory access denied");
};
/* Recorded for `@absolutejs/agent-memory/health`. A version conflict is the
 * store keeping two writers apart, not failing. */
const versionRefusal = (error: unknown) =>
  error instanceof Error &&
  (error.message === "Agent memory version conflict" ||
    error.message === "expectedVersion is required to replace memory");

export const createAgentMemory = ({
  store,
  authorize,
  codec = identityCodec,
  index,
  validateWrite,
  requireExpiration = false,
  maxTtlMs,
  now = Date.now,
  id = () => crypto.randomUUID(),
}: {
  store: AgentMemoryStore;
  authorize: AgentMemoryAuthorizer;
  codec?: AgentMemoryCodec;
  index?: AgentMemorySearchIndex;
  validateWrite?: (record: AgentMemoryRecord) => boolean | Promise<boolean>;
  requireExpiration?: boolean;
  maxTtlMs?: number;
  now?: () => number;
  id?: () => string;
}) => {
  if (
    maxTtlMs !== undefined &&
    (!Number.isSafeInteger(maxTtlMs) || maxTtlMs < 1)
  )
    throw new Error("Agent memory maxTtlMs must be a positive integer");
  const records = watchAgentMemoryCalls("store", store, {
    prefix: "store.",
    skip: versionRefusal,
  });
  const search =
    index && watchAgentMemoryCalls("index", index, { prefix: "index." });
  /* A value that won't encode or decode is the codec's key, not the store. */
  const coded = async <Result>(
    key: "decode" | "encode",
    work: () => Promise<Result> | Result,
  ) => {
    try {
      const result = await work();
      recordAgentMemorySuccess("codec", key);
      return result;
    } catch (error) {
      recordAgentMemoryProblem("codec", key, "key");
      throw error;
    }
  };
  const decode = async (
    stored: StoredAgentMemoryRecord,
  ): Promise<AgentMemoryRecord> => ({
    ...stored,
    value: await coded("decode", () =>
      codec.decode(stored.encodedValue, {
        scope: stored.scope,
        key: stored.key,
      }),
    ),
  });
  const permitted = async (
    operation: Parameters<AgentMemoryAuthorizer>[0]["operation"],
    actor: AgentMemoryActor,
    scope: AgentMemoryScope,
    record?: AgentMemoryRecord,
  ) => {
    assertScope(actor, scope);
    if (
      !(await authorize({
        operation,
        actor,
        scope,
        ...(record ? { record } : {}),
      }))
    )
      throw new Error(`Agent memory ${operation} denied`);
  };
  return {
    put: async (input: {
      actor: AgentMemoryActor;
      scope: AgentMemoryScope;
      key: string;
      value: unknown;
      provenance: AgentMemoryProvenance;
      sensitivity?: AgentMemoryRecord["sensitivity"];
      expiresAt?: string;
      requestId: string;
      expectedVersion?: number;
    }) => {
      await permitted("write", input.actor, input.scope);
      if (!input.provenance.digest)
        throw new Error("Memory provenance digest is required");
      if (input.expiresAt && !Number.isFinite(Date.parse(input.expiresAt)))
        throw new Error("Invalid memory expiration");
      if (requireExpiration && !input.expiresAt)
        throw new Error("Agent memory expiration is required");
      if (
        input.expiresAt &&
        maxTtlMs !== undefined &&
        Date.parse(input.expiresAt) > now() + maxTtlMs
      )
        throw new Error("Agent memory expiration exceeds retention policy");
      const existing = await records.get(input.scope, input.key);
      const timestamp = new Date(now()).toISOString();
      const record: AgentMemoryRecord = {
        id: existing?.id ?? id(),
        key: input.key,
        scope: structuredClone(input.scope),
        value: structuredClone(input.value),
        provenance: structuredClone(input.provenance),
        sensitivity: input.sensitivity ?? "internal",
        version: (existing?.version ?? 0) + 1,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        createdBy: structuredClone(input.actor),
      };
      if (validateWrite && !(await validateWrite(record)))
        throw new Error("Agent memory write failed trust validation");
      const stored: StoredAgentMemoryRecord = {
        ...record,
        encodedValue: await coded("encode", () =>
          codec.encode(record.value, {
            scope: record.scope,
            key: record.key,
          }),
        ),
      };
      delete (stored as Partial<AgentMemoryRecord>).value;
      const saved = await records.put({
        record: stored,
        requestId: input.requestId,
        ...(input.expectedVersion !== undefined
          ? { expectedVersion: input.expectedVersion }
          : {}),
      });
      const decoded = await decode(saved);
      await search?.upsert(decoded);
      return decoded;
    },
    get: async (
      actor: AgentMemoryActor,
      scope: AgentMemoryScope,
      key: string,
    ) => {
      await permitted("read", actor, scope);
      const stored = await records.get(scope, key);
      if (
        !stored ||
        (stored.expiresAt && stored.expiresAt <= new Date(now()).toISOString())
      )
        return undefined;
      const record = await decode(stored);
      await permitted("read", actor, scope, record);
      return record;
    },
    search: async (
      actor: AgentMemoryActor,
      scope: AgentMemoryScope,
      query: string,
      limit = 10,
    ) => {
      await permitted("search", actor, scope);
      const ranked = search
        ? await search.search({ scope, query, limit })
        : (await records.list(scope, Math.min(limit, 100))).map(
            (row, position) => ({ id: row.id, score: 1 / (position + 1) }),
          );
      const rows = await records.getByIds(ranked.map((item) => item.id));
      const byId = new Map(rows.map((row) => [row.id, row]));
      const output: Array<{ record: AgentMemoryRecord; score: number }> = [];
      for (const item of ranked) {
        const row = byId.get(item.id);
        if (
          !row ||
          (row.expiresAt && row.expiresAt <= new Date(now()).toISOString())
        )
          continue;
        const record = await decode(row);
        await permitted("read", actor, scope, record);
        output.push({ record, score: item.score });
      }
      return output;
    },
    list: async (actor: AgentMemoryActor, limit = 100) => {
      const scope = { tenantId: actor.tenantId, namespace: "*" };
      await permitted("search", actor, scope);
      const output: AgentMemoryRecord[] = [];
      const timestamp = new Date(now()).toISOString();
      for (const stored of await records.listRecords({
        tenantId: actor.tenantId,
        limit: Math.max(1, Math.min(limit, 200)),
      })) {
        if (stored.expiresAt && stored.expiresAt <= timestamp) continue;
        const record = await decode(stored);
        await permitted("read", actor, record.scope, record);
        output.push(record);
      }
      return output;
    },
    delete: async (
      actor: AgentMemoryActor,
      scope: AgentMemoryScope,
      key: string,
    ) => {
      await permitted("delete", actor, scope);
      const row = await records.get(scope, key);
      const removed = await records.delete(scope, key);
      if (removed && row) await search?.remove(row.id);
      return removed;
    },
    eraseSubject: async (actor: AgentMemoryActor, userId: string) => {
      const scope = { tenantId: actor.tenantId, namespace: "*", userId };
      await permitted("erase", actor, scope);
      const count = await records.eraseSubject({
        tenantId: actor.tenantId,
        userId,
      });
      await search?.eraseSubject?.({ tenantId: actor.tenantId, userId });
      return count;
    },
    prune: (limit = 1000) =>
      records.prune(new Date(now()).toISOString(), limit),
  };
};
