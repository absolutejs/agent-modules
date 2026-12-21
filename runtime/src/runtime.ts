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
  now = Date.now,
  id = makeId,
  leaseMs = 30_000,
  maxStepsPerClaim = 25,
  onEvent,
}: {
  store: AgentRuntimeStore;
  driver: AgentDriver;
  effects: AgentEffectExecutor;
  now?: () => number;
  id?: () => string;
  leaseMs?: number;
  maxStepsPerClaim?: number;
  onEvent?: (event: AgentRunEvent) => void | Promise<void>;
}): AgentRuntime => {
  /* Recorded for `@absolutejs/agent-runtime/health`. A run out of budget is
   * the runtime working, not the store failing. */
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
      await recordAgentRuntimeCall("events", "on-event", () => onEvent(event));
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
    work: () => Promise<Result>,
  ): Promise<{ run: AgentRun; settled: PromiseSettledResult<Result> }> => {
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
        if (latest?.status === "running" && latest.leaseOwner === workerId)
          renewed = await runs.heartbeat({
            ...lease,
            expectedVersion: latest.version,
          });
      }
      leaseHeld("heartbeat", renewed !== undefined);
      if (renewed) current = renewed;
      else held = false;
    };
    const timer = setInterval(
      () => {
        if (!held) return;
        // A store failure is recorded by the watched store; the next renewal
        // tries again.
        renewal = renewal.then(renew).catch(() => undefined);
      },
      Math.max(1, Math.floor(leaseMs / 3)),
    );
    const settled = await work().then(
      (value): PromiseSettledResult<Result> => ({ status: "fulfilled", value }),
      (reason: unknown): PromiseSettledResult<Result> => ({
        reason,
        status: "rejected",
      }),
    );
    clearInterval(timer);
    await renewal;
    return { run: current, settled };
  };

  const handle = async (
    run: AgentRun,
    workerId: string,
    result: AgentTransition,
  ): Promise<AgentRun> => {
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
      const requested = await append(run, workerId, {
        kind: "effect.requested",
        name: result.name,
        input: result.input,
        idempotencyKey: result.idempotencyKey,
        usage: { ...result.usage, actions: (result.usage?.actions ?? 0) + 1 },
      });
      const executed = await leased(requested.run, workerId, () =>
        recordAgentRuntimeCall(
          "effects",
          result.name,
          () =>
            effects.execute({
              run: requested.run,
              step: requested.step,
              name: result.name,
              payload: result.input,
              idempotencyKey: result.idempotencyKey,
            }),
          undefined,
          deferred,
        ),
      );
      if (executed.settled.status === "fulfilled")
        return (
          await append(executed.run, workerId, {
            kind: "effect.completed",
            name: result.name,
            output: executed.settled.value,
            idempotencyKey: result.idempotencyKey,
          })
        ).run;
      const error: unknown = executed.settled.reason;
      if (error instanceof AgentEffectDeferredError) {
        if (!Number.isFinite(Date.parse(error.retryAt)))
          throw new Error("Invalid deferred effect retry timestamp");
        return transition(executed.run, workerId, {
          status: "waiting",
          wakeAt: error.retryAt,
        });
      }
      const failed = await append(executed.run, workerId, {
        kind: "effect.failed",
        name: result.name,
        output: {
          message: error instanceof Error ? error.message : "Effect failed",
        },
        idempotencyKey: result.idempotencyKey,
      });
      return transition(failed.run, workerId, {
        status: "failed",
        error: {
          code: "effect_failed",
          message: error instanceof Error ? error.message : "Effect failed",
          retryable: true,
        },
      });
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

  const resumePendingEffect = async (
    run: AgentRun,
    workerId: string,
    steps: readonly AgentStep[],
  ): Promise<AgentRun | undefined> => {
    const requested = steps.at(-1);
    if (
      requested?.kind !== "effect.requested" ||
      !requested.name ||
      !requested.idempotencyKey
    )
      return undefined;
    const name = requested.name;
    const idempotencyKey = requested.idempotencyKey;
    const executed = await leased(run, workerId, () =>
      recordAgentRuntimeCall(
        "effects",
        name,
        () =>
          effects.execute({
            run,
            step: requested,
            name,
            payload: requested.input,
            idempotencyKey,
          }),
        undefined,
        deferred,
      ),
    );
    if (executed.settled.status === "fulfilled")
      return (
        await append(executed.run, workerId, {
          kind: "effect.completed",
          name,
          output: executed.settled.value,
          idempotencyKey,
        })
      ).run;
    const error: unknown = executed.settled.reason;
    if (error instanceof AgentEffectDeferredError) {
      if (!Number.isFinite(Date.parse(error.retryAt)))
        throw new Error("Invalid deferred effect retry timestamp");
      return transition(executed.run, workerId, {
        status: "waiting",
        wakeAt: error.retryAt,
      });
    }
    const message = error instanceof Error ? error.message : "Effect failed";
    const failed = await append(executed.run, workerId, {
      kind: "effect.failed",
      name: requested.name,
      output: { message },
      idempotencyKey: requested.idempotencyKey,
    });
    return transition(failed.run, workerId, {
      status: "failed",
      error: { code: "effect_failed", message, retryable: true },
    });
  };

  return {
    start: async (input) => {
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
      await runs.createRun(run);
      await emit({ type: "run.created", run });
      return run;
    },
    cancel: (runId) =>
      runs.requestCancel({ runId, now: new Date(now()).toISOString() }),
    list: (input) => runs.listRuns(input),
    inspect: async (runId) => {
      const run = await runs.getRun(runId);
      return run ? { run, steps: await runs.listSteps(runId) } : undefined;
    },
    workOne: async (workerId) => {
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
        if (current.cancelRequestedAt) {
          run = await transition(current, workerId, { status: "cancelled" });
          break;
        }
        run = current;
        const steps = await runs.listSteps(run.id);
        try {
          const resumed = await resumePendingEffect(run, workerId, steps);
          if (resumed) {
            run = resumed;
            continue;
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
          const driving = run;
          const driven = await leased(driving, workerId, () =>
            recordAgentRuntimeCall("driver", "next", () =>
              driver.next({
                run: driving,
                steps,
                remaining: remainingBudget(driving.budget, driving.usage),
              }),
            ),
          );
          run = driven.run;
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
