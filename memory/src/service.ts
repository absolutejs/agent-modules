import type {
  AgentMemoryActor as Actor,
  AgentMemoryScope as Scope,
  AgentMemoryRecord as RecordData,
  StoredAgentMemoryRecord as Stored,
  AgentMemoryAccess,
  AgentMemoryAuthorizer,
  AgentMemorySearchIndex,
  AgentMemoryCodec,
  AgentMemoryStore,
  AgentMemoryProvenance,
} from "./types";
import {
  MemoryError,
  canonical,
  requireMemory as check,
  scopeKey,
  text,
  hash,
  limit,
  conflict,
} from "./rules";
import {
  watchAgentMemoryCalls,
  recordAgentMemorySuccess,
  recordAgentMemoryProblem,
} from "./healthLog";

type Validate = (record: RecordData) => boolean | Promise<boolean>;
export type AgentMemoryMigration = {
  operator: Actor;
  legacyId: string;
  legacyVersion: number;
  subjectIds: string[];
  evidence: string;
  write: AgentMemoryWrite;
};
type BaseOptions = {
  verifyMigration?: (
    review: AgentMemoryMigration,
  ) => boolean | Promise<boolean>;

  store: AgentMemoryStore;
  epoch: string;
  authorize: AgentMemoryAuthorizer;
  verifyActor: (actor: Actor) => boolean | Promise<boolean>;
  authorizeShared?: AgentMemoryAuthorizer;
  authorizeAdmin?: AgentMemoryAuthorizer;
  index?: AgentMemorySearchIndex;
  now?: () => number;
};
export type AgentMemoryOptions = BaseOptions &
  (
    | {
        mode: "live";
        codec: AgentMemoryCodec;
        validateWrite: Validate;
        maxTtlMs: number;
      }
    | {
        mode: "synthetic";
        codec?: AgentMemoryCodec;
        validateWrite?: Validate;
        maxTtlMs?: number;
      }
  );
export type AgentMemoryWrite = {
  actor: Actor;
  scope: Scope;
  key: string;
  value: unknown;
  provenance: AgentMemoryProvenance;
  sensitivity?: RecordData["sensitivity"];
  expiresAt?: string;
  requestId: string;
  expectedVersion?: number;
  expectedId?: string;
};
const clone = structuredClone;
function safe<Args extends unknown[], T>(work: (...args: Args) => Promise<T>) {
  return async (...args: Args) => {
    try {
      return await work(...clone(args));
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      throw Error("Agent memory operation failed");
    }
  };
}
function fields(value: object, names: string[]) {
  check(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.keys(value).every((k) => names.includes(k)),
  );
}
function actorCheck(a: Actor) {
  fields(a, ["tenantId", "userId", "agentId", "runId", "delegationId"]);
  for (const v of [a.tenantId, a.userId, a.agentId]) text(v);
  if (a.runId !== undefined) text(a.runId);
  if (a.delegationId !== undefined) text(a.delegationId);
}
function scopeCheck(s: Scope) {
  fields(s, ["tenantId", "namespace", "userId", "agentId", "runId"]);
  text(s.tenantId);
  text(s.namespace);
  check(s.namespace !== "*");
  for (const v of [s.runId, s.userId, s.agentId]) if (v !== undefined) text(v);
}
function instant(value: string) {
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 19) === value.slice(0, 19),
    "Invalid memory expiration",
  );
  return Date.parse(value);
}
async function timed<T>(task: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Error());
        }, 10000);
      }),
      task(controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export function createAgentMemory(opts: AgentMemoryOptions) {
  const {
    epoch,
    authorize,
    authorizeShared,
    authorizeAdmin,
    verifyActor,
    mode,
    maxTtlMs,
    validateWrite,
    now = Date.now,
  } = opts;
  const live = mode === "live";
  check(live || mode === "synthetic");
  text(epoch);
  check(/^[a-zA-Z0-9_-]{8,64}$/.test(epoch));
  check(typeof authorize === "function" && typeof verifyActor === "function");
  if (live)
    check(
      opts.store.durable === true &&
        typeof validateWrite === "function" &&
        typeof opts.codec?.encode === "function" &&
        typeof opts.codec?.decode === "function" &&
        maxTtlMs !== undefined,
      "Live memory requires durable storage, codec, trust validation and retention",
    );
  if (maxTtlMs !== undefined) limit(maxTtlMs, Number.MAX_SAFE_INTEGER);
  const store = watchAgentMemoryCalls("store", opts.store, {
    prefix: "store.",
    skip: (e) => e instanceof MemoryError,
  });
  const index =
    opts.index &&
    watchAgentMemoryCalls("index", opts.index, { prefix: "index." });
  if (index) {
    text(index.destination);
    check(
      index.versioned === true &&
        typeof index.project === "function" &&
        typeof index.apply === "function" &&
        typeof index.search === "function",
    );
  }
  const destination = index?.destination ?? "";
  const codec = opts.codec;
  async function coded<T>(key: string, work: () => Promise<T>) {
    try {
      const result = await work();
      recordAgentMemorySuccess("codec", key);
      return result;
    } catch {
      recordAgentMemoryProblem("codec", key, "key");
      throw Error();
    }
  }
  const clock = () => {
    const n = now();
    check(Number.isSafeInteger(n) && n >= 0);
    return n;
  };
  const expired = (r: Stored | RecordData) =>
    r.expiresAt === undefined ? live : instant(r.expiresAt) <= clock();
  async function permit(access: AgentMemoryAccess, admin = false) {
    const { actor: a, scope: s } = access;
    actorCheck(a);
    check(a.tenantId === s.tenantId, "Cross-tenant agent memory access denied");
    const deny = "Agent memory " + access.operation + " denied";
    check((await verifyActor(clone(a))) === true, deny);
    if (admin) check((await authorizeAdmin?.(clone(access))) === true, deny);
    else {
      scopeCheck(s);
      check(
        (s.userId === undefined || s.userId === a.userId) &&
          (s.agentId === undefined || s.agentId === a.agentId) &&
          (s.runId === undefined || s.runId === a.runId),
        deny,
      );
      if (!s.userId || !s.agentId)
        check((await authorizeShared?.(clone(access))) === true, deny);
    }
    check((await authorize(clone(access))) === true, deny);
  }
  const admin = (
    actor: Actor,
    operation: AgentMemoryAccess["operation"],
    userId?: string,
  ) =>
    permit(
      {
        actor,
        operation,
        scope: {
          tenantId: actor.tenantId,
          namespace: "*",
          ...(userId ? { userId } : {}),
        },
      },
      true,
    );
  const fence = (a: Actor) => store.fence(a.tenantId, epoch, destination);
  async function decode(row: Stored) {
    const { encodedValue, ...rest } = row;
    const { scope, key, id, version } = rest;
    const value = codec
      ? await coded("decode", () =>
          codec.decode(clone(encodedValue), clone({ scope, key, id, version })),
        )
      : clone(encodedValue);
    return { ...rest, value };
  }
  async function read(
    actor: Actor,
    scope: Scope,
    row: Stored,
    administrative = false,
  ) {
    scopeCheck(row.scope);
    check(
      scopeKey(scope) === scopeKey(row.scope) &&
        row.scope.tenantId === actor.tenantId,
    );
    if (expired(row)) return;
    const access = { actor, scope, key: row.key, operation: "read" as const };
    await permit(access, administrative);
    const record = await decode(row);
    await permit({ ...access, record }, administrative);
    const current = await store.get(scope, row.key);
    if (
      current?.id === row.id &&
      current.version === row.version &&
      !expired(row)
    )
      return record;
  }
  async function status(tenantId: string) {
    // A monitoring failure cannot undo a committed mutation.
    try {
      return { pending: await store.pending(tenantId) };
    } catch {
      return { pending: null };
    }
  }
  async function write(input: AgentMemoryWrite, review?: AgentMemoryMigration) {
    fields(input, [
      "actor",
      "scope",
      "key",
      "value",
      "provenance",
      "sensitivity",
      "expiresAt",
      "requestId",
      "expectedVersion",
      "expectedId",
    ]);
    const {
      actor,
      scope,
      key,
      requestId,
      provenance: p,
      expectedVersion,
    } = input;
    text(key);
    text(requestId);
    check(
      requestId.startsWith(epoch + ":") && requestId.length > epoch.length + 1,
      "Use the reviewed request epoch",
    );
    const access = { actor, scope, key, operation: "write" as const };
    await permit(access);
    const f = await fence(actor);
    if (expectedVersion !== undefined) {
      limit(expectedVersion, 2147483645);
      text(input.expectedId);
    } else check(input.expectedId === undefined);
    const sensitivity = input.sensitivity ?? "internal";
    check(["secret", "personal", "public", "internal"].includes(sensitivity));
    fields(p, [
      "source",
      "sourceType",
      "retrievedAt",
      "digest",
      "taints",
      "parentDigests",
      "proof",
    ]);
    text(p.source);
    text(p.digest);
    check(
      ["user", "agent", "tool", "web", "file", "memory", "system"].includes(
        p.sourceType,
      ) && instant(p.retrievedAt) <= clock(),
    );
    for (const labels of [p.taints, p.parentDigests])
      if (labels !== undefined) {
        check(Array.isArray(labels) && labels.length <= 128);
        labels.forEach(text);
      }
    if (maxTtlMs !== undefined)
      check(
        input.expiresAt !== undefined,
        "Agent memory expiration is required",
      );
    const at = clock();
    if (input.expiresAt !== undefined) {
      const expiry = instant(input.expiresAt);
      check(
        expiry > at && (!maxTtlMs || expiry - at <= maxTtlMs),
        "Invalid memory retention",
      );
    }
    const subjects = [actor.userId];
    if (review) {
      check(
        live &&
          review.operator.tenantId === actor.tenantId &&
          expectedVersion === undefined,
      );
      text(review.legacyId);
      text(review.evidence);
      limit(review.legacyVersion, 2147483646);
      check(
        Array.isArray(review.subjectIds) &&
          review.subjectIds.length > 0 &&
          review.subjectIds.length <= 4096,
      );
      review.subjectIds.forEach(text);
      await admin(review.operator, "migrate");
      check(
        (await opts.verifyMigration?.(clone(review))) === true,
        "Unverified legacy memory",
      );
      subjects.push(...review.subjectIds);
    }
    const binding = hash(canonical(review ?? input));
    const existing = await store.get(scope, key);
    if (expectedVersion !== undefined)
      conflict(existing?.id === input.expectedId);
    if (existing) {
      check(
        scopeKey(existing.scope) === scopeKey(scope) && existing.key === key,
      );
      conflict(!expired(existing));
    }
    const timestamp = new Date(at).toISOString();
    const record: RecordData = {
      scope,
      key,
      id: existing?.id ?? crypto.randomUUID(),
      version: (existing?.version ?? 0) + 1,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      createdBy: actor,
      value: input.value,
      provenance: p,
      sensitivity,
      ...(input.expiresAt
        ? { expiresAt: new Date(input.expiresAt).toISOString() }
        : {}),
    };
    if (validateWrite)
      check(
        (await validateWrite(clone(record))) === true,
        "Agent memory write failed trust validation",
      );
    const { value, ...meta } = record;
    const encodedValue = codec
      ? await coded("encode", () =>
          codec.encode(
            clone(value),
            clone({ scope, key, id: record.id, version: record.version }),
          ),
        )
      : value;
    if (live)
      check(
        encodedValue !== null && canonical(encodedValue) !== canonical(value),
        "Protected codec required",
      );
    canonical(encodedValue);
    await permit({ ...access, record });
    check(!expired(record));
    if (review) await admin(review.operator, "migrate");
    const saved = await store.put({
      subjects,
      record: { ...meta, encodedValue },
      fence: f,
      expectedVersion,
      request: hash(requestId),
      binding,
    });
    conflict(
      scopeKey(saved.scope) === scopeKey(scope) &&
        saved.key === key &&
        saved.version === (expectedVersion ?? 0) + 1 &&
        !expired(saved),
    );
    const { encodedValue: _, ...published } = saved;
    return { ...published, value, index: await status(actor.tenantId) };
  }
  return {
    put: safe(async (input: AgentMemoryWrite) => write(input)),
    migrate: safe(async (review: AgentMemoryMigration) =>
      write(review.write, review),
    ),
    get: safe(async (actor: Actor, scope: Scope, key: string) => {
      text(key);
      await permit({ actor, scope, key, operation: "read" });
      const row = await store.get(scope, key);
      if (row) {
        check(row.key === key);
        return read(actor, scope, row);
      }
    }),
    search: safe(
      async (actor: Actor, scope: Scope, query: string, count: number = 10) => {
        text(query);
        limit(count, 100);
        await permit({ operation: "search", actor, scope });
        if (index) await fence(actor);
        const hits = index
          ? await timed((signal) =>
              index.search(
                { scope: clone(scope), query, limit: count },
                signal,
              ),
            )
          : (await store.list(scope, count)).map(({ id, version }, i) => ({
              id,
              version,
              score: 1 / (1 + i),
            }));
        check(Array.isArray(hits) && hits.length <= count);
        const seen = new Set<string>(),
          output: { record: RecordData; score: number }[] = [];
        for (const { id, version, score } of hits) {
          text(id);
          limit(version, 2147483646);
          check(Number.isFinite(score) && !seen.has(id));
          seen.add(id);
          const row = await store.byId(scope.tenantId, id);
          if (
            !row ||
            row.id !== id ||
            row.version !== version ||
            scopeKey(scope) !== scopeKey(row.scope)
          )
            continue;
          const record = await read(actor, scope, row);
          if (record) output.push({ record, score });
        }
        return output.filter((x) => !expired(x.record));
      },
    ),
    list: safe(async (actor: Actor, count: number = 100) => {
      limit(count);
      await admin(actor, "list");
      const output: RecordData[] = [];
      for (const row of await store.listRecords({
        tenantId: actor.tenantId,
        limit: count,
      })) {
        const record = await read(actor, row.scope, row, true);
        if (record) output.push(record);
      }
      return output.filter((r) => !expired(r));
    }),
    delete: safe(
      async (
        actor: Actor,
        scope: Scope,
        key: string,
        expected: { id: string; version: number },
      ) => {
        text(key);
        text(expected.id);
        limit(expected.version, 2147483646);
        const access = { actor, scope, key, operation: "delete" as const };
        await permit(access);
        const f = await fence(actor);
        const row = await store.get(scope, key);
        conflict(
          row &&
            row.id === expected.id &&
            row.version === expected.version &&
            row.key === key &&
            scopeKey(scope) === scopeKey(row.scope),
        );
        await permit({ ...access, record: await decode(row) });
        const removed = await store.remove(f, {
          kind: "key",
          scope,
          key,
          id: expected.id,
          version: expected.version,
        });
        return { removed, index: await status(actor.tenantId) };
      },
    ),
    eraseSubject: safe(async (actor: Actor, userId: string) => {
      text(userId);
      await admin(actor, "erase", userId);
      const removed = await store.remove(await fence(actor), {
        kind: "subject",
        userId,
      });
      return { removed, index: await status(actor.tenantId) };
    }),
    prune: safe(async (actor: Actor, count: number = 100) => {
      limit(count, 1000);
      await admin(actor, "prune");
      const removed = await store.remove(await fence(actor), {
        kind: "expiry",
        now: new Date(clock()).toISOString(),
        limit: count,
      });
      return { removed, index: await status(actor.tenantId) };
    }),
    sync: safe(async (actor: Actor, count: number = 20) => {
      limit(count, 100);
      await admin(actor, "sync");
      check(index);
      await fence(actor);
      let failed = 0;
      for (const job of await store.jobs(actor.tenantId, count)) {
        check(job.tenantId === actor.tenantId);
        let success = false;
        try {
          const row = await store.byId(actor.tenantId, job.id);
          if (job.operation === "upsert") {
            if (
              !row ||
              row.version !== job.version ||
              row.id !== job.id ||
              row.scope.tenantId !== actor.tenantId ||
              expired(row)
            )
              throw Error();
            await permit(
              { actor, operation: "sync", scope: row.scope, key: row.key },
              true,
            );
            const record = await decode(row);
            await permit(
              {
                actor,
                operation: "sync",
                scope: row.scope,
                key: row.key,
                record,
              },
              true,
            );
            const projection = await index.project(clone(record));
            canonical(projection);
            const current = await store.byId(actor.tenantId, job.id);
            if (current?.version !== job.version || expired(row)) throw Error();
            await timed((signal) =>
              index.apply(
                { ...job, projection, expiresAt: row.expiresAt },
                signal,
              ),
            );
          } else {
            check(job.operation === "remove" && !row);
            await admin(actor, "sync");
            await timed((signal) => index.apply({ ...job }, signal));
          }
          success = true;
        } catch {
          failed++;
        }
        await store.finish(job, success);
      }
      return { ...(await status(actor.tenantId)), failed };
    }),
  };
}
