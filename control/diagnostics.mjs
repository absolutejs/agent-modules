// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/agent-control", name: "createAgentPlaygroundHandler" },
];
function inspect(input, { absent, unknown }) {
  function playground(r) {
    callbacks(r, "adapter", ["catalog", "plan", "execute"]);
    callbacks(r, "plans", ["save", "get"]);
    r.callback("authorize");
    r.callback("authorizeMutation");
    r.callback("now", true);
    r.limit("planTtlMs");
  }
  function callbacks(r, key, names) {
    if (r.object(key)) for (const name of names) r.callback(key + "." + name);
  }
  playground(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agent-control diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
