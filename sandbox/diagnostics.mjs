// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/agent-sandbox", name: "authorizeAgentSandboxAction" },
];
function inspect(input, { absent, unknown }) {
  function sandbox(r, c) {
    const action = (key) => c.argumentLiteral(1, key);
    const valid = /^[^\x00-\x1f\x7f]{1,512}$/;
    stringField(r, action("requestId"), "requestId", valid);
    for (const [key, target] of [
      ["id", "capabilityId"],
      ["kind", "kind"],
    ]) {
      const a = r.get(key),
        b = action(target);
      stringField(r, a, key, valid);
      stringField(r, b, target, valid);
      if (typeof a === "string" && typeof b === "string" && a !== b)
        r.errors.add("Mismatched capability " + key);
    }
    const kind = r.get("kind");
    if (
      typeof kind === "string" &&
      !["http", "filesystem", "process"].includes(kind)
    )
      r.errors.add("Unknown capability kind");
    if (kind !== "http") return;
    const method = action("method"),
      url = action("url");
    stringField(r, method, "HTTP method", /^(GET|POST|HEAD|PUT|PATCH|DELETE)$/);
    stringField(r, url, "HTTP URL");
    if (
      (method === "GET" || method === "HEAD") &&
      action("body") !== absent &&
      action("body") !== unknown
    )
      r.errors.add("Omit the request body for GET or HEAD");
    if (typeof url !== "string") return;
    try {
      const u = new URL(url);
      if (
        u.protocol !== "https:" ||
        u.username ||
        u.password ||
        url.length > 8192 ||
        !safePath(u.pathname) ||
        /[\\#\s]/.test(url) ||
        url.split("?")[0] !== u.origin + u.pathname
      )
        r.errors.add("Use a canonical HTTPS request URL");
      for (const key of ["origins", "methods", "pathPrefixes"]) {
        const list = c.members?.(key, "list")?.map((x) => x.literal("$self"));
        if ((!list && r.get(key) === unknown) || list?.includes(unknown)) {
          r.pending.add(key);
          continue;
        }
        if (
          !list?.some(
            (x) =>
              typeof x === "string" &&
              (key === "origins"
                ? x === u.origin
                : key === "methods"
                  ? x === method
                  : safePath(x) &&
                    (x === "/" ||
                      u.pathname === x ||
                      u.pathname.startsWith(x + "/"))),
          ) &&
          !(key === "methods" && method === unknown)
        )
          r.errors.add("Request outside capability " + key);
      }
    } catch {
      r.errors.add("Invalid sandbox URL");
    }
  }
  function stringField(r, v, key, pattern) {
    if (v === unknown) r.pending.add(key);
    else if (
      typeof v !== "string" ||
      !v.trim() ||
      (pattern && !pattern.test(v))
    )
      r.errors.add("Invalid " + key);
  }
  function safePath(path) {
    return (
      path.startsWith("/") &&
      !/[\\%?#\x00-\x1f\x7f]/.test(path) &&
      Buffer.byteLength(path) <= 4096 &&
      (path === "/" ||
        path
          .slice(1)
          .split("/")
          .every((x) => x && x !== "." && x !== ".."))
    );
  }
  sandbox(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agent-sandbox diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
