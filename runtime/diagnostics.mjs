// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/agent-runtime", name: "createAgentRuntime" },
];
function inspect(input, { absent, unknown }) {
  function runtime(r) {
    r.limit("leaseMs");
    const lease = r.get("leaseMs");
    if (typeof lease === "number" && lease > 2147483647)
      r.errors.add("leaseMs exceeds the runtime timer limit");
    r.limit("maxStepsPerClaim");
    r.callback("now", true);
    r.callback("id", true);
    r.callback("driverSpend");
  }
  runtime(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agent-runtime diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
