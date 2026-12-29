// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/agent-conformance", name: "inspectAgentConformance" },
];
function inspect(input, { absent, unknown }) {
  function reports(r, c) {
    const profile = c.argumentLiteral(1);
    if (profile !== absent)
      choice(r, "profile", profile, ["selected", "execution-adapter"]);
    const rows = c.members?.("$self", "list");
    if (!rows) {
      r.pending.add("reports");
      return;
    }
    const seen = new Set();
    for (const row of rows) {
      const suite = row.literal("suite");
      bound(r, "observedAt", row.literal("observedAt"), Date.now(), 0);
      if (suite === unknown) {
        r.pending.add("suite");
        continue;
      }
      if (
        typeof suite !== "string" ||
        !Object.hasOwn(conformanceSuites, suite) ||
        seen.has(suite)
      ) {
        r.errors.add("Unknown or repeated conformance suite");
        continue;
      }
      seen.add(suite);
      const required = conformanceSuites[suite],
        items = row.items?.("results");
      if (!items) {
        if (row.literal("results") === unknown) r.pending.add("results");
        else r.errors.add("Provide scenario results");
        continue;
      }
      if (items.length !== required.length)
        r.errors.add("Incomplete conformance suite");
      const names = new Set();
      let passed = 0,
        failed = 0;
      for (const item of items) {
        const name = item.literal("name"),
          ok = item.literal("passed"),
          error = item.literal("error");
        if (name === unknown) r.pending.add("scenario");
        else if (
          typeof name !== "string" ||
          !required.includes(name) ||
          names.has(name)
        )
          r.errors.add("Unknown or duplicate scenario");
        else names.add(name);
        if (ok === unknown) r.pending.add("scenario outcome");
        else if (ok === true) passed++;
        else if (ok === false) failed++;
        else r.errors.add("Use boolean scenario outcomes");
        if (error === unknown) r.pending.add("scenario error");
        else if (error !== absent && (ok === true || typeof error !== "string"))
          r.errors.add("Invalid scenario error");
      }
      for (const [key, count] of [
        ["passed", passed],
        ["failed", failed],
      ])
        bound(
          r,
          key,
          row.literal(key),
          items.length - (key === "passed" ? failed : passed),
          count,
        );
    }
  }
  function choice(r, key, v, values) {
    if (v === unknown) r.pending.add(key);
    else if (typeof v !== "string" || !values.includes(v))
      r.errors.add("Unsupported " + key);
  }
  function bound(r, key, value, max, min = 1) {
    if (value === unknown) r.pending.add(key);
    else if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < min ||
      value > max
    )
      r.errors.add("Invalid " + key + " range");
  }
  const conformanceSuites = {
    "agent-capability": [
      "capability/replay",
      "capability/concurrent-maximum-use",
      "capability/confused-deputy",
      "capability/scope-escalation",
      "capability/lookalike-origin",
    ],
    "agent-action": [
      "action/single-use-lease",
      "action/failed-execution-consumes-lease",
      "action/denial-cannot-lease",
      "action/approval-input-binding",
    ],
    "agent-task": ["task/owner-isolation"],
    "agent-egress": [
      "egress/private-network",
      "egress/lookalike-host",
      "egress/redirect-credential-isolation",
    ],
    "agent-execution": [
      "execution/idempotent-enqueue",
      "execution/unknown-not-retried",
    ],
    "agent-durable-execution-boundary": [
      "execution-boundary/replay",
      "execution-boundary/mutated-input",
      "execution-boundary/tenant-inventory",
      "execution-boundary/concurrent-dispatch",
      "execution-boundary/expired-lease",
      "execution-boundary/crash-recovery",
      "execution-boundary/unknown-outcome",
      "execution-boundary/drain-resume",
    ],
    "agent-effect-adapter-registry": [
      "adapter-registry/uncertified-activation",
      "adapter-registry/descriptor-drift",
      "adapter-registry/stale-certification",
      "adapter-registry/effect-scope",
      "adapter-registry/evidence-revocation",
      "adapter-registry/reconciliation-setup",
    ],
    "agent-effect-adapter-installations": [
      "adapter-installations/default-off",
      "adapter-installations/tenant-fence",
      "adapter-installations/descriptor-drift",
      "adapter-installations/destination-credential-scope",
      "adapter-installations/spend-mandate-budget",
    ],
    "agent-effect-adapter-execution": [
      "adapter-execution/authorization-before-credentials",
      "adapter-execution/exact-credential-resolution",
      "adapter-execution/context-binding",
      "adapter-execution/capability-binding",
      "adapter-execution/unknown-outcome",
    ],
    "agent-effect-recovery": [
      "effect-recovery/authorization-before-evidence",
      "effect-recovery/tenant-fence",
      "effect-recovery/evidence-fail-closed",
      "effect-recovery/concurrent-resolution",
      "effect-recovery/explicit-retry-proof",
      "effect-recovery/append-only-history",
    ],
    "agent-effect-evidence": [
      "effect-evidence/signature-before-persistence",
      "effect-evidence/delivery-dedup-resume",
      "effect-evidence/immutable-binding",
      "effect-evidence/normalized-data-only",
    ],
    "agent-effect-reconciliation-runtime": [
      "effect-reconciliation/authorization-before-credentials",
      "effect-reconciliation/reference-before-credentials",
      "effect-reconciliation/replica-lease",
      "effect-reconciliation/stale-attempt-fence",
      "effect-reconciliation/normalized-evidence",
      "effect-reconciliation/safe-health-failure",
      "effect-reconciliation/tenant-scope",
    ],
    "agent-control": ["control/kill-switch-first"],
    "agent-discovery": [
      "discovery/signed-descriptor",
      "discovery/deterministic-search",
    ],
    "agent-runtime": [
      "runtime/crash-recovery-idempotency",
      "runtime/budget-fails-before-effect",
      "runtime/cancellation",
    ],
    "agent-trust": [
      "trust/external-data-is-not-instruction",
      "trust/taint-propagation",
      "trust/secret-action-sink",
    ],
    "agent-memory": [
      "memory/cross-tenant",
      "memory/expiration",
      "memory/subject-erasure",
      "memory/poisoning",
    ],
    "agent-inbox": [
      "inbox/signature",
      "inbox/deduplication",
      "inbox/lease-race",
      "inbox/schedule-crash",
    ],
    "a2a-1.0": [
      "a2a/protocol-version",
      "a2a/task-owner-isolation",
      "a2a/required-extension",
      "a2a/terminal-subscription",
      "a2a/push-url",
    ],
    "mcp-2025-11-25": [
      "mcp/negotiated-version",
      "mcp/session-binding",
      "mcp/task-owner-isolation",
      "mcp/url-elicitation-capability",
      "mcp/url-elicitation-destination",
    ],
    "arazzo-1.1": [
      "arazzo/dependency-order",
      "arazzo/cycle",
      "arazzo/policy-before-effect",
      "arazzo/unsupported-before-effect",
      "arazzo/discovery-transport",
    ],
    "webmcp-2026-07-draft": [
      "webmcp/input-before-effect",
      "webmcp/default-deny",
      "webmcp/metadata-poisoning",
      "webmcp/cross-origin",
      "webmcp/abort-lifecycle",
    ],
  };
  reports(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agent-conformance diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
