import { recordAgentControlProblem, watchAgentControlCalls } from "./healthLog";
import type { OperationStore } from "./index";

/* Recorded for `@absolutejs/agent-control/health`. A key reused for a
 * different request is the store refusing it, not failing. */
const reusedKey = (error: unknown) =>
  error instanceof Error &&
  error.message === "Idempotency key reused with different input";

/** The operation store, with each call recorded for health. A completion
 *  that lost its lease counts as a conflict. */
const watchedStores = new WeakMap<OperationStore, OperationStore>();
export const watchOperationStore = (store: OperationStore): OperationStore => {
  const known = watchedStores.get(store);
  if (known) return known;
  const watched = watchAgentControlCalls("operations", store, {
    prefix: "operations.",
    skip: reusedKey,
  });
  const wrapped: OperationStore = {
    claim: (...args) => watched.claim(...args),
    complete: async (...args) => {
      const done = await watched.complete(...args);
      if (!done)
        recordAgentControlProblem(
          "operations",
          "operations.complete",
          "conflict",
        );
      return done;
    },
  };
  watchedStores.set(store, wrapped);
  watchedStores.set(wrapped, wrapped);
  return wrapped;
};
