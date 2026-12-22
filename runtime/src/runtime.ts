import { withSpendRun, spendCall } from "@absolutejs/billing/spend";
import {
  AgentEffectNotAppliedError,
  type AgentScope,
  type AgentDriverSpend,
  type AgentDriverContext,
} from "./types";
const valid = (v: string) =>
  typeof v === "string" &&
  v.trim().length > 0 &&
  v.length <= 512 &&
  !v.includes("\0");
function scopeOf(v: AgentScope) {
  if (!valid(v?.tenantId) || !valid(v?.userId))
    throw Error("Verified run scope required");
  return { tenantId: v.tenantId, userId: v.userId };
}
import { normalizeUsage, remainingBudget, zeroUsage } from "./budget";
import {
  recordAgentRuntimeCall,
  recordAgentRuntimeProblem,
  recordAgentRuntimeSuccess,
  watchAgentRuntimeCalls,
} from "./healthLog";
import { AgentEffectDeferredError } from "./types";
import type {
  AgentDriver,
  AgentEffectExecutor,
  AgentRun,
  AgentRunEvent,
  AgentRuntime,
  AgentRuntimeStore,
  AgentStep,
  AgentTransition,
} from "./types";

const makeId = () => crypto.randomUUID();

export const createAgentRuntime = ({
  store,
  driver,
  effects,
  driverSpend,
  recoverDriver,
  now = Date.now,
  id = makeId,
  leaseMs = 30_000,
  maxStepsPerClaim = 25,
  onEvent,
}: {
  store: AgentRuntimeStore;
  driver: AgentDriver;
  effects: AgentEffectExecutor;
  driverSpend: (
    ctx: AgentDriverContext & { billingRunId: string },
  ) => AgentDriverSpend | Promise<AgentDriverSpend>;
  recoverDriver?: (
    ctx: AgentDriverContext & { billingRunId: string },
  ) => Promise<
    | { transition: AgentTransition; evidence: string; operator: string }
    | undefined
  >;
  now?: () => number;
  id?: () => string;
  leaseMs?: number;
  maxStepsPerClaim?: number;
  onEvent?: (event: AgentRunEvent) => void | Promise<void>;
}): AgentRuntime => {
  /* Recorded for `@absolutejs/agent-runtime/health`. A run out of budget is
   * the runtime working, not the store failing. */
  if (
    effects?.durable !== true ||
    ![effects.lookup, effects.submit, effects.cancel, driverSpend].every(
      (fn) => typeof fn === "function",
    )
  )
    throw Error("Durable effects and driver spend policy required");
  if (
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < 1 ||
    leaseMs > 2147483647 ||
    !Number.isSafeInteger(maxStepsPerClaim) ||
    maxStepsPerClaim < 1
  )
    throw Error("Invalid run limits");
  const owned = async (id: string, scope: AgentScope) => {
    const { tenantId, userId } = scopeOf(scope);
    const run = await runs.getRun(id);
    return run && run.actor.tenantId === tenantId && run.actor.userId === userId
      ? run
      : undefined;
  };
  const budgetRefusal = (error: unknown) =>
    error instanceof Error &&
    error.message.startsWith("Agent budget exceeded:");
  const runs = watchAgentRuntimeCalls("store", store, {
    prefix: "store.",
    skip: budgetRefusal,
  });
  const deferred = (error: unknown) =>
    error instanceof AgentEffectDeferredError;
  const emit = async (event: AgentRunEvent) => {
    if (onEvent)
      await recordAgentRuntimeCall("events", "on-event", () =>
        onEvent(structuredClone(event)),
      ).catch(() => undefined);
  };
  const leaseHeld = (key: string, held: boolean) => {
    if (held) recordAgentRuntimeSuccess("leases", key);
    else recordAgentRuntimeProblem("leases", key, "conflict");
  };
  const transition = async (
    run: AgentRun,
    workerId: string,
    change: Omit<
      Parameters<AgentRuntimeStore["transition"]>[0],
      "runId" | "workerId" | "expectedVersion" | "now"
    >,
  ) => {
    const updated = await runs.transition({
      runId: run.id,
      workerId,
      expectedVersion: run.version,
      now: new Date(now()).toISOString(),
      ...change,
    });
    leaseHeld("transition", updated !== undefined);
    if (!updated) throw new Error("Agent run lease or version was lost");
    await emit({ type: "run.transitioned", run: updated });
    return updated;
  };
  const append = async (
    run: AgentRun,
    workerId: string,
    value: Omit<
      AgentStep,
      "id" | "runId" | "sequence" | "createdAt" | "usage"
    > & { usage?: Parameters<typeof normalizeUsage>[0] },
  ) => {
    const steps = await runs.listSteps(run.id);
    const step: AgentStep = {
      ...value,
      id: id(),
      runId: run.id,
      sequence: steps.length + 1,
      createdAt: new Date(now()).toISOString(),
      usage: normalizeUsage(value.usage),
    };
    const updated = await runs.appendStep({
      runId: run.id,
      workerId,
      expectedVersion: run.version,
      step,
      now: step.createdAt,
    });
    leaseHeld("append", updated !== undefined);
    if (!updated)
      throw new Error("Agent run lease, sequence, or version was lost");
    await emit({ type: "step.appended", run: updated, step });
    return { run: updated, step };
  };

  /* A model call or an effect can outlast the lease. While one is in flight
   * the lease is renewed every third of leaseMs, so no other worker claims
   * the run and repeats the call; renewing stops when the call settles. When
   * a cancellation request moved the version, renewing continues on the new
   * version while the run is still this worker's. */
  const leased = async <Result>(
    run: AgentRun,
    workerId: string,
    work: (signal: AbortSignal) => Promise<Result>,
  ): Promise<{ run: AgentRun; settled: PromiseSettledResult<Result> }> => {
    const controller = new AbortController();
    let current = run;
    let held = true;
    let renewal = Promise.resolve();
    const renew = async () => {
      const at = now();
      const lease = {
        leaseExpiresAt: new Date(at + leaseMs).toISOString(),
        now: new Date(at).toISOString(),
        runId: current.id,
        workerId,
      };
      let renewed = await runs.heartbeat({
        ...lease,
        expectedVersion: current.version,
      });
      if (!renewed) {
        const latest = await runs.getRun(current.id);
        if (
          latest?.status === "running" &&
          latest.leaseOwner === workerId &&
          latest.cancelRequestedAt &&
          latest.version === current.version + 1
        )
          renewed = await runs.heartbeat({
            ...lease,
            expectedVersion: latest.version,
          });
      }
      leaseHeld("heartbeat", renewed !== undefined);
      if (renewed) current = renewed;
      else held = false;
      if (!held || current.cancelRequestedAt) controller.abort();
    };
    const timer = setInterval(
      () => {
        if (!held) return;
        // A store failure is recorded by the watched store; the next renewal
        // tries again.
        renewal = renewal.then(renew).catch(() => {
          held = false;
          controller.abort();
        });
      },
      Math.min(250, Math.max(1, Math.floor(leaseMs / 3))),
    );
    const settled = await Promise.resolve()
      .then(() => work(controller.signal))
      .then(
        (value): PromiseSettledResult<Result> => ({
          status: "fulfilled",
          value,
        }),
        (reason: unknown): PromiseSettledResult<Result> => ({
          reason,
          status: "rejected",
        }),
      );
    clearInterval(timer);
    await renewal;
    if (!held) throw Error("Agent lease lost");
    const actual = await runs.getRun(run.id);
    if (
      !actual ||
      actual.leaseOwner !== workerId ||
      actual.status !== "running" ||
      !(Date.parse(actual.leaseExpiresAt ?? "") > now()) ||
      (actual.version !== current.version &&
        !(actual.cancelRequestedAt && actual.version === current.version + 1))
    )
      throw Error("Agent lease lost");
    return { run: actual, settled };
  };

  const handle = async (
    run: AgentRun,
    workerId: string,
    result: AgentTransition,
  ): Promise<AgentRun> => {
    if (
      result.type === "continue" &&
      result.kind &&
      !["thought", "observation", "message"].includes(result.kind)
    )
      throw Error("Invalid step kind");
    if (result.type === "continue")
      return (
        await append(run, workerId, {
          kind: result.kind ?? "observation",
          name: result.name,
          input: result.input,
          output: result.output,
          usage: result.usage,
        })
      ).run;
    if (result.type === "effect") {
      if (!valid(result.name) || !valid(result.idempotencyKey))
        throw Error("Invalid effect identity");
      normalizeUsage(result.usage);
      const old = (await runs.listSteps(run.id)).find(
        (step) =>
          step.kind === "effect.requested" &&
          step.idempotencyKey === result.idempotencyKey,
      );
      if (old)
        return transition(run, workerId, {
          status: "failed",
          error: {
            code: "duplicate_effect",
            message: "Effect key already consumed",
            retryable: false,
          },
        });
      const requested = await append(run, workerId, {
        kind: "effect.requested",
        name: result.name,
        input: structuredClone(result.input),
        idempotencyKey: result.idempotencyKey,
        usage: { ...result.usage, actions: (result.usage?.actions ?? 0) + 1 },
      });
      const fresh = await runs.getRun(run.id);
      if (
        fresh?.cancelRequestedAt &&
        fresh.version === requested.run.version + 1 &&
        fresh.leaseOwner === workerId
      )
        return transition(fresh, workerId, { status: "cancelled" });
      if (
        !fresh ||
        fresh.version !== requested.run.version ||
        fresh.leaseOwner !== workerId ||
        !(Date.parse(fresh.leaseExpiresAt ?? "") > now())
      )
        throw Error("Effect dispatch fenced");
      return resolveEffect(fresh, workerId, requested.step, true);
    }
    if (result.type === "checkpoint") {
      const checkpointed = await append(run, workerId, {
        kind: "checkpoint",
        output: { reason: result.reason, checkpoint: result.checkpoint },
      });
      return transition(checkpointed.run, workerId, {
        status: "suspended",
        checkpoint: result.checkpoint,
      });
    }
    if (result.type === "wait") {
      if (!Number.isFinite(Date.parse(result.until)))
        throw new Error("Invalid wait timestamp");
      const waiting = await append(run, workerId, {
        kind: "wait",
        output: { reason: result.reason, until: result.until },
      });
      return transition(waiting.run, workerId, {
        status: "waiting",
        wakeAt: result.until,
        checkpoint: result.checkpoint,
      });
    }
    if (result.type === "handoff") {
      const handed = await append(run, workerId, {
        kind: "handoff",
        output: {
          target: result.target,
          input: result.input,
          reason: result.reason,
        },
      });
      return transition(handed.run, workerId, {
        status: "handed_off",
        output: {
          target: result.target,
          input: result.input,
          reason: result.reason,
        },
      });
    }
    if (result.type === "complete") {
      const completed = await append(run, workerId, {
        kind: "completed",
        output: result.output,
      });
      return transition(completed.run, workerId, {
        status: "completed",
        output: result.output,
      });
    }
    const failed = await append(run, workerId, {
      kind: "failed",
      output: { code: result.code, message: result.message },
    });
    return transition(failed.run, workerId, {
      status: "failed",
      error: {
        code: result.code,
        message: result.message,
        retryable: result.retryable ?? false,
      },
    });
  };

  const hold = (run: AgentRun, workerId: string) =>
    transition(run, workerId, {
      status: "waiting",
      wakeAt: new Date(now() + 30000).toISOString(),
      error: {
        code: "review_required",
        message: "Awaiting verified outcome",
        retryable: false,
      },
    });
  const resolveEffect = async (
    run: AgentRun,
    workerId: string,
    step: AgentStep,
    submit = false,
  ) => {
    const { name, idempotencyKey } = step;
    if (!name || !idempotencyKey) return hold(run, workerId);
    const executed = await leased(run, workerId, (signal) =>
      recordAgentRuntimeCall(
        "effects",
        name,
        async () => {
          const req = {
            run,
            step,
            name,
            payload: step.input,
            idempotencyKey,
            signal,
          };
          if (run.cancelRequestedAt) await effects.cancel(req);
          return submit ? effects.submit(req) : effects.lookup(req);
        },
        undefined,
        deferred,
      ),
    );
    const current = executed.run;
    if (executed.settled.status === "fulfilled") {
      const done = await append(current, workerId, {
        kind: "effect.completed",
        name,
        idempotencyKey,
        output: executed.settled.value,
      });
      return current.cancelRequestedAt
        ? transition(done.run, workerId, { status: "cancelled" })
        : done.run;
    }
    const e = executed.settled.reason;
    if (
      e instanceof AgentEffectDeferredError &&
      Number.isFinite(Date.parse(e.retryAt))
    )
      return transition(current, workerId, {
        status: "waiting",
        wakeAt: e.retryAt,
      });
    if (e instanceof AgentEffectNotAppliedError) {
      const failed = await append(current, workerId, {
        kind: "effect.failed",
        name,
        idempotencyKey,
      });
      return transition(failed.run, workerId, {
        status: current.cancelRequestedAt ? "cancelled" : "failed",
        error: {
          code: "not_applied",
          message: "Effect not applied",
          retryable: false,
        },
      });
    }
    return hold(current, workerId);
  };
  return {
    start: async (input) => {
      scopeOf(input.actor);
      normalizeUsage(input.budget);
      const timestamp = new Date(now()).toISOString();
      const run: AgentRun = {
        id: input.idempotencyKey ?? id(),
        actor: input.actor,
        agent: input.agent,
        goal: input.goal,
        input: input.input,
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        status: "queued",
        budget: input.budget ?? {},
        usage: zeroUsage(),
        version: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      if (!valid(run.id)) throw Error("Invalid run ID");
      await runs.createRun(run);
      await emit({ type: "run.created", run });
      return run;
    },
    cancel: async (runId, scope) => {
      if (!(await owned(runId, scope))) return undefined;
      const run = await runs.requestCancel({
        runId,
        now: new Date(now()).toISOString(),
      });
      if (run?.pendingStep) {
        const step = (await runs.listSteps(runId)).at(-1);
        if (
          step?.kind === "effect.requested" &&
          step.id === run.pendingStep &&
          step.name &&
          step.idempotencyKey
        )
          await effects.cancel({
            run,
            step,
            name: step.name,
            idempotencyKey: step.idempotencyKey,
            payload: step.input,
            signal: new AbortController().signal,
          });
      }
      return run;
    },
    list: async (input) => runs.listRuns({ ...input, ...scopeOf(input) }),
    inspect: async (runId, scope) => {
      const run = await owned(runId, scope);
      return run ? { run, steps: await runs.listSteps(runId) } : undefined;
    },
    workOne: async (workerId) => {
      if (!valid(workerId)) throw Error("Worker identity required");
      const claimedAt = now();
      let run = await runs.claimDue({
        workerId,
        now: new Date(claimedAt).toISOString(),
        leaseExpiresAt: new Date(claimedAt + leaseMs).toISOString(),
      });
      if (!run) return undefined;
      await emit({ type: "run.claimed", run });
      for (
        let count = 0;
        count < maxStepsPerClaim && run.status === "running";
        count += 1
      ) {
        const current = await runs.getRun(run.id);
        if (!current) throw new Error("Claimed run disappeared");
        scopeOf(current.actor);
        if (
          current.leaseOwner !== workerId ||
          current.status !== "running" ||
          !(Date.parse(current.leaseExpiresAt ?? "") > now()) ||
          (current.version !== run.version &&
            !(current.cancelRequestedAt && current.version === run.version + 1))
        )
          throw Error("Agent lease lost");
        run = current;
        const steps = await runs.listSteps(run.id);
        const last = steps.at(-1);
        try {
          if (last?.kind === "effect.requested") {
            run = await resolveEffect(run, workerId, last);
            continue;
          }
          if (last?.kind === "driver.reviewed") {
            run = run.cancelRequestedAt
              ? await transition(run, workerId, { status: "cancelled" })
              : await handle(run, workerId, last.input as AgentTransition);
            continue;
          }
          if (last?.kind === "driver.requested") {
            const review = await recoverDriver?.({
              run,
              steps,
              remaining: remainingBudget(run.budget, run.usage),
              signal: new AbortController().signal,
              billingRunId: last.name!,
            });
            if (!review || !valid(review.evidence) || !valid(review.operator))
              return hold(run, workerId);
            run = (
              await append(run, workerId, {
                kind: "driver.reviewed",
                input: review.transition,
                output: {
                  operator: review.operator,
                  evidence: review.evidence,
                },
              })
            ).run;
            run = run.cancelRequestedAt
              ? await transition(run, workerId, { status: "cancelled" })
              : await handle(run, workerId, review.transition);
            continue;
          }
          if (current.cancelRequestedAt) {
            run = await transition(current, workerId, { status: "cancelled" });
            break;
          }
          // Cancellation increments the durable version while a driver is awaiting
          // a model. Re-read before using its result, so no stale result can start
          // an effect and cancellation does not wait for lease expiry.
          const cancelledWhileDriving = async () => {
            const latest = await runs.getRun(run!.id);
            if (
              latest?.cancelRequestedAt &&
              latest.status === "running" &&
              latest.leaseOwner === workerId &&
              latest.leaseExpiresAt &&
              Date.parse(latest.leaseExpiresAt) > now()
            )
              return transition(latest, workerId, { status: "cancelled" });
            return undefined;
          };
          const billingRunId =
            "driver-" +
            new Bun.CryptoHasher("sha256")
              .update(
                JSON.stringify([
                  run.actor.tenantId,
                  run.actor.userId,
                  run.id,
                  steps.length + 1,
                ]),
              )
              .digest("hex");
          const context = {
            run,
            steps,
            remaining: remainingBudget(run.budget, run.usage),
          };
          const spend = await driverSpend({
            ...structuredClone(context),
            billingRunId,
            signal: new AbortController().signal,
          });
          if (spend.kind !== "paid" && spend.kind !== "no-cost")
            throw Error("Driver spend classification required");
          if (spend.kind === "paid") {
            if (
              spend.policy.runId !== billingRunId ||
              !["managed-ai", "direct"].includes(spend.mode)
            )
              throw Error("Unbound driver spend");
            run = (
              await append(run, workerId, {
                kind: "driver.requested",
                name: billingRunId,
              })
            ).run;
          }
          const fresh = await runs.getRun(run.id);
          if (
            !fresh ||
            fresh.version !== run.version ||
            fresh.cancelRequestedAt ||
            fresh.leaseOwner !== workerId ||
            !(Date.parse(fresh.leaseExpiresAt ?? "") > now())
          )
            throw Error("Driver dispatch fenced");
          const driven = await leased(run, workerId, (signal) =>
            recordAgentRuntimeCall("driver", "next", async () => {
              const drive = () =>
                driver.next({ ...structuredClone(context), signal });
              return spend.kind === "no-cost"
                ? drive()
                : withSpendRun(spend.policy, () =>
                    spend.mode === "managed-ai"
                      ? drive()
                      : spendCall(
                          {
                            kind: "inference",
                            route: billingRunId,
                            input: context,
                          },
                          drive,
                        ),
                  );
            }),
          );
          run = driven.run;
          if (spend.kind === "paid" && driven.settled.status === "rejected")
            return hold(run, workerId);
          const cancelled = await cancelledWhileDriving();
          if (cancelled) {
            run = cancelled;
            break;
          }
          if (driven.settled.status === "rejected") throw driven.settled.reason;
          run = await handle(run, workerId, driven.settled.value);
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith("Agent budget exceeded:")
          ) {
            run = await transition(run, workerId, {
              status: "failed",
              error: {
                code: "budget_exceeded",
                message: error.message,
                retryable: false,
              },
            });
            break;
          }
          throw error;
        }
      }
      if (run.status === "running") {
        run = await transition(run, workerId, { status: "queued" });
      }
      return run;
    },
  };
};
