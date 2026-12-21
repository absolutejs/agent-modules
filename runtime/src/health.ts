/**
 * `@absolutejs/agent-runtime/health` — the health checks of the agent
 * runtime, for `@absolutejs/health`. Each check is described, so a status
 * page can import it. All of them are for the team.
 *
 *   const checker = createHealthChecker({
 *     checks: createAgentRuntimeHealthChecks({ store }),
 *   });
 *
 * Nothing to wire: `createAgentRuntime` records each call to the store, the
 * driver, the effect executor and `onEvent`, and each lease it keeps or
 * loses. A run out of budget and a deferred effect don't count. Give `store`
 * to also check for runs no worker is picking up. Messages name dependencies,
 * methods, effect names and counts only: never a run, goal, actor or input.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  agentRuntimeCounts,
  agentRuntimeHealthEvents,
  type AgentRuntimeFailureKind,
  type AgentRuntimeHealthEvent,
  type AgentRuntimeHealthSeries,
} from "./healthLog";
import type { AgentRun, AgentRuntimeStore } from "./types";

export {
  clearAgentRuntimeHealthLog,
  type AgentRuntimeHealthEvent,
} from "./healthLog";

export type AgentRuntimeHealthCheckName =
  | "agent_runtime_store"
  | "agent_runtime_driver"
  | "agent_runtime_effects"
  | "agent_runtime_events"
  | "agent_runtime_leases"
  | "agent_runtime_backlog";

export type AgentRuntimeHealthOptions = {
  /** The runtime's store, to check for runs no worker is picking up. */
  store?: Pick<AgentRuntimeStore, "listRuns">;
  /** How long a due run may wait for a worker before it counts as stalled.
   *  Default 5 min. */
  stalledAfterMs?: number;
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly AgentRuntimeHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<AgentRuntimeHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/agent-runtime";
const DEFAULT_STALLED_AFTER_MS = 5 * 60_000;
/* listRuns returns the newest runs first, at most this many. */
const RUNS_READ = 200;
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly AgentRuntimeHealthEvent["kind"][] = [
  "credentials",
  "schema",
];
const REASONS: Partial<Record<AgentRuntimeFailureKind, string>> = {
  invalid: ": it returns values it can't use",
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  readonly: ": it only accepts reads",
  rejected: ": it refuses the request",
  schema: ": its tables are missing or out of date",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly AgentRuntimeHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly AgentRuntimeHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createAgentRuntimeHealthChecks = (
  options: AgentRuntimeHealthOptions = {},
): HealthCheckDefinition[] => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: AgentRuntimeHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: AgentRuntimeHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: AgentRuntimeFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = agentRuntimeHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = agentRuntimeCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  const part = (
    name: AgentRuntimeHealthCheckName,
    series: AgentRuntimeHealthSeries,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    words: { failed: string; working: string },
    settings?: { quiet?: AgentRuntimeFailureKind },
  ) =>
    add(name, { impact: "partial_outage", ...description }, () =>
      judge(series, words, settings),
    );

  part(
    "agent_runtime_store",
    "store",
    {
      summary:
        "The run store fails, so runs can't be started, claimed, stepped or finished. Missing tables fail at once.",
      title: "Agent runtime store",
    },
    { failed: "The run store failed", working: "The run store answers" },
  );

  part(
    "agent_runtime_driver",
    "driver",
    {
      summary:
        "The agent driver (the model call that picks each run's next step) fails or times out, so runs stop making progress.",
      title: "Agent runtime driver",
    },
    {
      failed: "The agent driver failed",
      working: "The agent driver answers",
    },
  );

  part(
    "agent_runtime_effects",
    "effects",
    {
      summary:
        "The effect executor fails, so the runs that requested those effects fail. A deferred effect doesn't count.",
      title: "Agent runtime effects",
    },
    { failed: "Effects failed", working: "Effects run" },
  );

  part(
    "agent_runtime_events",
    "events",
    {
      impact: "degraded",
      summary:
        "onEvent fails. The runtime awaits it, so each failure also fails the step or transition that emitted it.",
      title: "Agent runtime events",
    },
    { failed: "onEvent failed", working: "Run events are delivered" },
  );

  part(
    "agent_runtime_leases",
    "leases",
    {
      impact: "degraded",
      summary:
        "Workers lose their lease on runs: another worker took the run over, or the store refused a renewal. The run's work is thrown away and redone.",
      title: "Agent runtime leases",
    },
    { failed: "A worker lost its lease", working: "Workers keep their leases" },
  );

  /* A due run nobody claims means no worker is running, or every worker is
   * stuck. Read from the store, so it holds across restarts. */
  const store = options.store;
  if (store) {
    const stalledAfterMs = options.stalledAfterMs ?? DEFAULT_STALLED_AFTER_MS;
    const minutes = Math.round(stalledAfterMs / 60_000);
    add(
      "agent_runtime_backlog",
      {
        summary: `Runs have been due for more than ${minutes} min without a worker taking them: queued, waking, or abandoned by a worker that stopped. No worker is running, or every worker is stuck.`,
        title: "Agent runtime backlog",
      },
      async () => {
        const due = now() - stalledAfterMs;
        const before = (value: string | undefined) =>
          value !== undefined && Date.parse(value) <= due;
        const read = async (
          status: AgentRun["status"],
          stalled: (run: AgentRun) => boolean,
        ) => {
          const found = await store.listRuns({ limit: RUNS_READ, status });
          return {
            more: found.length >= RUNS_READ,
            stalled: found.filter(stalled).length,
          };
        };
        try {
          const [queued, waiting, running] = await Promise.all([
            read("queued", (run) => before(run.updatedAt)),
            read("waiting", (run) => before(run.wakeAt)),
            read("running", (run) => before(run.leaseExpiresAt)),
          ]);
          const stalled = queued.stalled + waiting.stalled + running.stalled;
          const observed = {
            abandoned: running.stalled,
            queued: queued.stalled,
            stalledAfterMs,
            waking: waiting.stalled,
          };
          if (stalled === 0)
            return verdict("pass", "Workers are taking due runs", observed);
          const atLeast = queued.more || waiting.more || running.more;
          return verdict(
            "warn",
            `${atLeast ? "At least " : ""}${plural(stalled, "run has", "runs have")} been due for more than ${minutes} min without a worker taking ${stalled === 1 ? "it" : "them"}`,
            observed,
          );
        } catch {
          return verdict("warn", "The run store couldn't be read for due runs");
        }
      },
    );
  }

  return checks;
};
