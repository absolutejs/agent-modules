import type {
  AgentInboxAccess,
  AgentInboxActor,
  AgentInboxCodec,
  AgentInboxEvent,
  AgentInboxStore,
  AgentInboxVerifier,
  AgentInboxTransaction,
  AgentInboxStatus,
  AgentInboxSubscription,
  AgentScheduleInput,
  InboxRows,
  StoredInboxMessage,
  AgentInboxHandler,
  AgentInboxMessage,
  AgentInboxReview,
} from "./types";
import {
  AgentInboxVerificationError,
  InboxError,
  bound,
  check,
  digest,
  fields,
  hash,
  instant,
  iso,
  match,
  owner,
  publicSchedule,
  safe,
  summary,
  target,
  text,
} from "./rules";
import {
  recordAgentInboxCall,
  recordAgentInboxProblem,
  recordAgentInboxSuccess,
  watchAgentInboxCalls,
} from "./healthLog";
import { createAgentRuntimeInboxHandler, runtimeRequest } from "./runtime";
export { AgentInboxVerificationError, AgentInboxConflict } from "./rules";
export { createAgentRuntimeInboxHandler } from "./runtime";
type Decision<T> = (input: T) => boolean | Promise<boolean>;
export type AgentInboxOptions = {
  store: AgentInboxStore;
  actor: AgentInboxActor;
  verifyActor: Decision<AgentInboxActor>;
  authorize: Decision<AgentInboxAccess>;
  verifiers: Record<string, AgentInboxVerifier>;
  maxBodyBytes?: number;
  now?: () => number;
  runtime?: ReturnType<typeof createAgentRuntimeInboxHandler>;
  verifyCompletion?: Decision<{ message: AgentInboxMessage; receipt: unknown }>;
  verifyReview?: Decision<{
    actor: AgentInboxActor;
    message: AgentInboxMessage;
    review: AgentInboxReview;
  }>;
} & (
  | { mode: "live"; codec: AgentInboxCodec }
  | { mode: "synthetic"; codec?: AgentInboxCodec }
);
const copy = structuredClone;
const triggerKeys = [
  "id",
  "target",
  "source",
  "enabled",
  "createdAt",
  "maxAttempts",
  "messageTtlMs",
];
function trigger(t: AgentInboxSubscription | AgentScheduleInput) {
  text(t.id);
  target(t.target);
  text(t.source);
  instant(t.createdAt);
  check(typeof t.enabled === "boolean");
  bound(t.maxAttempts, 1, 10);
  bound(t.messageTtlMs, 1000, 2592000000);
}
function clearLease(m: StoredInboxMessage) {
  delete m.leaseExpiresAt;
  delete m.workerId;
}
function finish(
  m: StoredInboxMessage,
  status: "completed" | "cancelled" | "dead_letter" | "expired",
) {
  m.status = status;
  clearLease(m);
  delete m.encodedPayload;
}
function recover(m: StoredInboxMessage, time: string) {
  if (
    m.status === "started" &&
    (m.leaseExpiresAt! <= time || m.expiresAt <= time)
  ) {
    m.status = "review";
    clearLease(m);
  }
  if (m.expiresAt <= time) {
    delete m.encodedPayload;
    if (m.status === "pending" || m.status === "leased") finish(m, "expired");
  } else if (m.status === "leased" && m.leaseExpiresAt! <= time) {
    if (m.attempts >= m.maxAttempts) finish(m, "dead_letter");
    else {
      clearLease(m);
      m.status = "pending";
    }
  }
}
function newMessage(
  t: AgentInboxSubscription | InboxRows["schedules"],
  origin: AgentInboxMessage["origin"],
  eventId: string,
  kind: string,
  verifiedBy: string,
  at: number,
  created: number,
): StoredInboxMessage {
  return {
    id: crypto.randomUUID(),
    origin,
    subscriptionId: t.id,
    target: t.target,
    source: t.source,
    stream: "stream" in t ? t.stream : "schedule",
    sourceEventId: eventId,
    kind,
    provenance: { verifiedBy, verifiedAt: iso(created) },
    status: "pending",
    attempts: 0,
    maxAttempts: t.maxAttempts,
    notBefore: iso(at),
    expiresAt: iso(at + t.messageTtlMs),
    createdAt: iso(created),
    updatedAt: iso(created),
  };
}
export function createAgentInbox(options: AgentInboxOptions) {
  const {
    verifyActor,
    authorize,
    verifyCompletion,
    verifyReview,
    mode,
    codec,
    runtime,
    now = Date.now,
  } = options;
  const actor = copy(options.actor);
  owner(actor);
  fields(actor, ["tenantId", "userId", "agentId"]);
  const { tenantId } = actor;
  check(mode === "synthetic" || mode === "live");
  check(typeof verifyActor === "function" && typeof authorize === "function");
  if (mode === "live")
    check(
      options.store.durable === true &&
        typeof codec?.encode === "function" &&
        typeof codec.decode === "function",
    );
  const max = bound(options.maxBodyBytes ?? 1048576, 1, 1048576);
  const verifiers = new Map(Object.entries(options.verifiers));
  const store = watchAgentInboxCalls("store", options.store, {
    prefix: "store.",
    skip: (e) => e instanceof InboxError,
  });
  const tx = <T>(work: (t: AgentInboxTransaction) => Promise<T>) =>
    store.transaction(tenantId, work);
  const time = () => iso(now());
  const active = new Map<string, AbortController>();
  function owned(t: AgentInboxActor) {
    match(
      t.tenantId === tenantId &&
        t.agentId === actor.agentId &&
        t.userId === actor.userId,
    );
  }
  async function permit(
    operation: AgentInboxAccess["operation"],
    context: Omit<AgentInboxAccess, "actor" | "operation"> = {},
  ) {
    if (context.target) {
      if (operation === "ingest") match(context.target.tenantId === tenantId);
      else owned(context.target);
    }
    if (
      (await verifyActor(copy(actor))) !== true ||
      (await authorize(copy({ actor, operation, ...context }))) !== true
    )
      throw new InboxError("Agent inbox denied");
  }
  async function code(
    method: "encode" | "decode",
    v: unknown,
    t: AgentInboxMessage["target"],
    id: string,
    purpose: "schedule" | "message",
  ) {
    digest(v);
    if (!codec) return copy(v);
    try {
      const value = await codec[method](copy(v), {
        target: copy(t),
        messageId: id,
        purpose,
      });
      const fingerprint = digest(value);
      if (mode === "live" && method === "encode")
        check(value !== null && fingerprint !== digest(v));
      recordAgentInboxSuccess("codec", method);
      return value;
    } catch {
      recordAgentInboxProblem("codec", method, "key");
      throw Error();
    }
  }
  async function save(t: AgentInboxTransaction, m: StoredInboxMessage) {
    m.updatedAt = time();
    await t.save("messages", m.id, m);
    return summary(m);
  }
  async function message(t: AgentInboxTransaction, id: string) {
    text(id);
    const m = await t.get("messages", id);
    match(m && m.id === id);
    owned(m.target);
    return m;
  }
  async function cancel(m: StoredInboxMessage) {
    if (m.status === "pending" || m.status === "leased") finish(m, "cancelled");
    else if (m.status === "started" || m.status === "review") {
      m.status = "review";
      clearLease(m);
      m.cancelRequested = true;
    } else if (m.runId) m.cancelRequested = true;
  }
  async function forward(m: StoredInboxMessage) {
    if (
      !runtime ||
      !m.runtimeDigest ||
      !m.cancelRequested ||
      m.cancellationForwarded
    )
      return;
    await runtime.cancel(summary(m), m.runtimeDigest);
    await tx(async (t) => {
      const current = await message(t, m.id);
      match(current.attemptId === m.attemptId && current.cancelRequested);
      current.cancellationForwarded = true;
      await save(t, current);
    });
  }
  async function toggle(
    k: "subscriptions" | "schedules",
    input: { id: string; enabled: boolean; expectedRevision: number },
  ) {
    const { id, enabled, expectedRevision } = input;
    text(id);
    check(typeof enabled === "boolean");
    bound(expectedRevision, 1, Number.MAX_SAFE_INTEGER);
    const old = await tx((t) => t.get(k, id));
    match(old);
    await permit(enabled ? "enable" : "disable", {
      target: old.target,
      trigger: "encodedPayload" in old ? publicSchedule(old) : old,
    });
    const cancelled = await tx(async (t) => {
      const row = await t.get(k, id);
      match(row && row.revision === expectedRevision);
      owned(row.target);
      if (row.enabled === enabled) return [];
      row.revision++;
      row.enabled = enabled;
      if (enabled && "nextAt" in row) {
        const at = instant(row.nextAt),
          delta = now() - at;
        if (delta >= 0)
          row.nextAt = iso(
            at + (Math.floor(delta / row.intervalMs) + 1) * row.intervalMs,
          );
      }
      await t.save(k, id, row);
      if (enabled) return [];
      const rows: StoredInboxMessage[] = [];
      while (true) {
        const affected = await t.list(
          "messages",
          { actor, origin: k, subscriptionId: id, active: true },
          32,
        );
        for (const m of affected) {
          await cancel(m);
          recover(m, time());
          await save(t, m);
          if (m.cancelRequested) {
            delete m.encodedPayload;
            rows.push(m);
          }
        }
        if (affected.length < 32) return rows;
      }
    });
    for (const m of cancelled) active.get(m.id)?.abort();
    for (const m of cancelled)
      if (m.runtimeDigest && m.cancelRequested)
        await forward(m).catch(() => {});
    return true;
  }
  async function ingest(input: AgentInboxEvent) {
    const { source, eventId, kind } = input;
    text(source);
    text(eventId);
    text(kind);
    check(input.body instanceof Uint8Array && input.body.byteLength <= max);
    const body = Uint8Array.from(input.body);
    const verifier = verifiers.get(source);
    if (!verifier) throw new AgentInboxVerificationError();
    const verified = await recordAgentInboxCall("verifiers", source, () =>
      verifier.verify({
        source,
        eventId,
        kind,
        headers: new Headers(input.headers),
        body: body.slice(),
      }),
    );
    if (
      verified?.valid !== true ||
      verified.tenantId !== tenantId ||
      verified.eventId !== eventId ||
      verified.kind !== kind ||
      verified.source !== source
    )
      throw new AgentInboxVerificationError();
    const { stream } = verified,
      payload = copy(verified.payload);
    text(verifier.id);
    text(stream);
    const key = digest([source, stream, eventId]),
      binding = digest([kind, hash(body), payload, verifier.id]);
    const event = { source, stream, kind, eventId };
    const filter = { source, stream, kind, enabled: true };
    const snapshot = async (t: AgentInboxTransaction) => {
      match(!(await t.get("quarantine", hash(source) + hash(eventId))));
      const old = await t.get("events", key);
      if (old) match(old.binding === binding);
      const subscriptions = old
        ? []
        : await t.list("subscriptions", filter, 101);
      bound(subscriptions.length, 0, 100);
      return { old, subscriptions };
    };
    await permit("ingest", { event });
    const { old, subscriptions } = await tx(snapshot);
    async function replay(ids: string[]) {
      for (const id of ids) {
        const row = await tx((t) => t.get("messages", id));
        match(row);
        await permit("ingest", {
          event,
          target: row.target,
          message: summary(row),
        });
      }
      return ids.map((id) => ({ id }));
    }
    if (old) return replay(old.ids);
    const at = now(),
      messages: StoredInboxMessage[] = [];
    for (const sub of subscriptions) {
      await permit("ingest", { event, target: sub.target, trigger: sub });
      const m = newMessage(
        sub,
        "subscriptions",
        eventId,
        kind,
        verifier.id,
        at,
        at,
      );
      m.payloadDigest = digest(payload);
      m.encodedPayload = await code(
        "encode",
        payload,
        m.target,
        m.id,
        "message",
      );
      messages.push(m);
    }
    await permit("ingest", { event });
    const committed = await tx(async (t) => {
      const current = await snapshot(t);
      if (current.old) return current.old.ids;
      match(digest(current.subscriptions) === digest(subscriptions));
      for (const m of messages) {
        match(m.expiresAt > time() && !(await t.get("messages", m.id)));
        await save(t, m);
      }
      await t.save("events", key, {
        id: key,
        binding,
        ids: messages.map((m) => m.id),
      });
      return undefined;
    });
    return committed ? replay(committed) : messages.map(({ id }) => ({ id }));
  }
  async function tick() {
    await permit("tick");
    const [s] = await tx((t) =>
      t.list("schedules", { actor, enabled: true, due: time() }, 1),
    );
    if (!s) return;
    await permit("tick", { target: s.target, trigger: publicSchedule(s) });
    const start = instant(s.nextAt),
      at = now();
    match(start <= at);
    const latest =
      start + Math.floor((at - start) / s.intervalMs) * s.intervalMs;
    const next = iso(latest + s.intervalMs);
    const m = newMessage(
      s,
      "schedules",
      s.id + ":" + iso(latest),
      s.kind,
      "agent-inbox:schedule",
      latest,
      at,
    );
    if (m.expiresAt > time()) {
      const value = await code(
        "decode",
        s.encodedPayload,
        s.target,
        s.id,
        "schedule",
      );
      m.payloadDigest = digest(value);
      m.encodedPayload = await code("encode", value, s.target, m.id, "message");
    }
    await permit("tick", { target: s.target, trigger: publicSchedule(s) });
    return tx(async (t) => {
      const current = await t.get("schedules", s.id);
      if (
        !current?.enabled ||
        current.revision !== s.revision ||
        current.nextAt !== s.nextAt ||
        next <= time()
      )
        return;
      current.nextAt = next;
      await t.save("schedules", s.id, current);
      if (m.expiresAt <= time()) return;
      match(!(await t.get("messages", m.id)));
      return save(t, m);
    });
  }
  async function sweep(t: AgentInboxTransaction, n: number) {
    const at = time(),
      rows = await t.list("messages", { actor, recover: at }, n);
    for (const m of rows) {
      recover(m, at);
      await save(t, m);
    }
    return rows.length;
  }
  async function workOne(
    workerId: string,
    handler?: AgentInboxHandler,
    options: { leaseMs?: number; signal?: AbortSignal } = {},
  ) {
    text(workerId);
    check(
      runtime
        ? !handler
        : typeof handler === "function" &&
            (mode === "synthetic" || typeof verifyCompletion === "function"),
    );
    const lease = bound(options.leaseMs ?? 30000, 100, 300000);
    const external = options.signal;
    await permit("claim");
    external?.throwIfAborted();
    const m = await tx(async (t) => {
      await sweep(t, 100);
      const [m] = await t.list(
        "messages",
        { actor, status: "pending", due: time() },
        1,
      );
      if (!m) return;
      if (m.expiresAt <= time() || m.attempts >= m.maxAttempts) {
        finish(m, m.expiresAt <= time() ? "expired" : "dead_letter");
        await save(t, m);
        return;
      }
      m.status = "leased";
      m.workerId = workerId;
      m.attemptId = crypto.randomUUID();
      m.attempts++;
      m.leaseExpiresAt = iso(Math.min(now() + lease, instant(m.expiresAt)));
      await save(t, m);
      return m;
    });
    if (!m) return;
    const controller = new AbortController();
    active.set(m.id, controller);
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Math.max(1, instant(m.leaseExpiresAt!) - now())),
      ...(external ? [external] : []),
    ]);
    let checking = false;
    const timer = setInterval(async () => {
      if (checking || signal.aborted) return;
      checking = true;
      try {
        const current = await tx((t) => message(t, m.id));
        if (
          current.attemptId !== m.attemptId ||
          !["leased", "started"].includes(current.status) ||
          current.leaseExpiresAt! <= time()
        )
          controller.abort();
      } catch {
        controller.abort();
      } finally {
        checking = false;
      }
    }, 250);
    timer.unref();
    try {
      const payload = await code(
        "decode",
        m.encodedPayload,
        m.target,
        m.id,
        "message",
      );
      match(digest(payload) === m.payloadDigest);
      const request = runtime ? runtimeRequest(summary(m), payload) : undefined;
      await permit("dispatch", { target: m.target, message: summary(m) });
      signal.throwIfAborted();
      const started = await tx(async (t) => {
        const row = await message(t, m.id);
        if (row.status !== "leased" || row.attemptId !== m.attemptId) return;
        const trigger = await t.get(row.origin, row.subscriptionId);
        match(
          trigger?.enabled && digest(trigger.target) === digest(row.target),
        );
        signal.throwIfAborted();
        if (row.leaseExpiresAt! <= time()) {
          recover(row, time());
          await save(t, row);
          return;
        }
        row.status = "started";
        if (request) row.runtimeDigest = digest(request);
        await save(t, row);
        return row;
      });
      if (!started) return;
      // Check the committed claim again after an asynchronous transaction commit.
      const fresh = await tx((t) => message(t, m.id));
      match(
        fresh.status === "started" &&
          fresh.attemptId === m.attemptId &&
          fresh.leaseExpiresAt! > time(),
      );
      signal.throwIfAborted();
      const receipt = await recordAgentInboxCall(
        "handlers",
        "handler",
        async () => {
          if (runtime && request) {
            await runtime.submit(request);
            const id = await runtime.lookup(
              summary(started),
              started.runtimeDigest!,
            );
            match(id);
            return id;
          }
          const result = await handler!({
            message: summary(started),
            payload,
            signal,
          });
          if (verifyCompletion)
            match(
              (await verifyCompletion({
                message: summary(started),
                receipt: result,
              })) === true,
            );
        },
      );
      const result = await tx(async (t) => {
        const row = await message(t, m.id);
        match(
          row.attemptId === m.attemptId &&
            (row.status === "started" || row.status === "review"),
        );
        if (!runtime && !verifyCompletion)
          match(
            row.status === "started" &&
              row.leaseExpiresAt! > time() &&
              !signal.aborted,
          );
        if (runtime) {
          text(receipt);
          row.runId = receipt;
        }
        finish(row, "completed");
        await save(t, row);
        return row;
      });
      if (result.cancelRequested && runtime)
        await forward(result).catch(() => {});
      return summary(result);
    } catch {
      // Only a pre-dispatch lease is safe to retry, even if the completion write failed.
      await tx(async (t) => {
        const row = await message(t, m.id);
        if (row.attemptId !== m.attemptId) return;
        if (row.status === "started") {
          row.status = "review";
          clearLease(row);
        } else if (row.status === "leased") {
          if (row.attempts >= row.maxAttempts) finish(row, "dead_letter");
          else {
            row.status = "pending";
            clearLease(row);
            row.notBefore = iso(
              now() + Math.min(300000, 1000 * 2 ** row.attempts),
            );
          }
        } else return;
        recover(row, time());
        await save(t, row);
      });
      throw Error();
    } finally {
      clearInterval(timer);
      if (active.get(m.id) === controller) active.delete(m.id);
    }
  }
  async function reconcile(id: string) {
    check(runtime);
    const m = await tx((t) => message(t, id));
    await permit("reconcile", { target: m.target, message: summary(m) });
    match(
      m.runtimeDigest &&
        (m.status === "review" ||
          m.status === "started" ||
          m.status === "completed"),
    );
    const runId = await runtime.lookup(summary(m), m.runtimeDigest);
    if (!runId) return summary(m);
    const current = await tx(async (t) => {
      const r = await message(t, id);
      match(
        r.attemptId === m.attemptId &&
          ["review", "started", "completed"].includes(r.status),
      );
      r.runId = runId;
      finish(r, "completed");
      await save(t, r);
      return r;
    });
    await forward(current);
    return tx(async (t) => summary(await message(t, id)));
  }
  async function review(raw: AgentInboxReview) {
    const r = copy(raw);
    fields(r, [
      "id",
      "attemptId",
      "decision",
      "evidence",
      "reason",
      "approvalId",
    ]);
    text(r.id);
    text(r.attemptId);
    text(r.evidence);
    text(r.reason);
    check(r.decision === "completed" || r.decision === "no_effect");
    const previous = await tx((t) => message(t, r.id));
    match(previous.status === "review" && previous.attemptId === r.attemptId);
    const access = {
      target: previous.target,
      message: summary(previous),
      review: r,
    };
    await permit("review", access);
    match(
      (await verifyReview?.({
        actor: copy(actor),
        message: summary(previous),
        review: copy(r),
      })) === true,
    );
    let accepted: string | undefined;
    if (r.decision === "completed" && previous.runtimeDigest) {
      check(runtime);
      accepted = await runtime.lookup(
        summary(previous),
        previous.runtimeDigest,
      );
      match(accepted);
    }
    if (r.decision === "no_effect" && previous.runtimeDigest) {
      check(runtime);
      match(!(await runtime.lookup(summary(previous), previous.runtimeDigest)));
    }
    await permit("review", access);
    return tx(async (t) => {
      const m = await message(t, r.id);
      match(m.status === "review" && m.attemptId === r.attemptId);
      const at = time();
      if (r.decision === "completed") {
        if (accepted) m.runId = accepted;
        finish(m, "completed");
      } else if (m.cancelRequested) finish(m, "cancelled");
      else if (m.expiresAt <= at) finish(m, "expired");
      else if (m.attempts >= m.maxAttempts) finish(m, "dead_letter");
      else {
        text(r.approvalId);
        const approvals = (m.approvals ??= []);
        match(!approvals.includes(r.approvalId));
        approvals.push(r.approvalId);
        delete m.runtimeDigest;
        m.status = "pending";
        m.notBefore = at;
      }
      await t.save("reviews", r.attemptId, { ...r, at, operator: actor });
      return save(t, m);
    });
  }
  return {
    subscribe: safe(async (raw: AgentInboxSubscription) => {
      const s = copy(raw);
      fields(s, [...triggerKeys, "kinds", "stream"]);
      trigger(s);
      text(s.stream);
      check(Array.isArray(s.kinds));
      bound(s.kinds.length, 1, 100);
      s.kinds.forEach(text);
      check(new Set(s.kinds).size === s.kinds.length);
      await permit("subscribe", { target: s.target, trigger: s });
      await tx(async (t) => {
        match(!(await t.get("subscriptions", s.id)));
        await t.save("subscriptions", s.id, { ...s, revision: 1 });
      });
    }),
    schedule: safe(async (raw: AgentScheduleInput) => {
      const s = copy(raw);
      fields(s, [...triggerKeys, "kind", "payload", "nextAt", "intervalMs"]);
      trigger(s);
      text(s.kind);
      bound(s.intervalMs, 1000, 31536000000);
      s.nextAt = iso(instant(s.nextAt));
      const { payload, ...rest } = s;
      await permit("schedule", { target: s.target, trigger: rest });
      const encodedPayload = await code(
        "encode",
        payload,
        s.target,
        s.id,
        "schedule",
      );
      await tx(async (t) => {
        match(!(await t.get("schedules", s.id)));
        await t.save("schedules", s.id, {
          ...rest,
          encodedPayload,
          revision: 1,
        });
      });
    }),
    listSubscriptions: safe(async (limit: number = 100) => {
      await permit("list");
      return tx((t) => t.list("subscriptions", { actor }, bound(limit)));
    }),
    listSchedules: safe(async (limit: number = 100) => {
      await permit("list");
      return (
        await tx((t) => t.list("schedules", { actor }, bound(limit)))
      ).map((s) => ({ ...publicSchedule(s), revision: s.revision }));
    }),
    listMessages: safe(
      async (status?: AgentInboxStatus, limit: number = 100) => {
        await permit("list");
        return (
          await tx((t) => t.list("messages", { actor, status }, bound(limit)))
        ).map(summary);
      },
    ),
    setSubscriptionEnabled: safe((input: Parameters<typeof toggle>[1]) =>
      toggle("subscriptions", input),
    ),
    setScheduleEnabled: safe((input: Parameters<typeof toggle>[1]) =>
      toggle("schedules", input),
    ),
    cancelMessage: safe(async (id: string) => {
      const previous = await tx((t) => message(t, id));
      await permit("cancel", {
        target: previous.target,
        message: summary(previous),
      });
      const row = await tx(async (t) => {
        const current = await message(t, id);
        await cancel(current);
        recover(current, time());
        await save(t, current);
        return current;
      });
      active.get(id)?.abort();
      if (row.runtimeDigest && row.cancelRequested)
        await forward(row).catch(() => {});
      return tx(async (t) => summary(await message(t, id)));
    }),
    sweep: safe(async (limit: number = 100) => {
      await permit("sweep");
      return tx((t) => sweep(t, bound(limit, 1, 1000)));
    }),
    workOne: safe(workOne),
    review: safe(review),
    reconcile: safe(reconcile),
    ingest: safe(ingest),
    tickSchedule: safe(tick),
  };
}
