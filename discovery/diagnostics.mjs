// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/agent-discovery", name: "submitAgentDocument" },
];
function inspect(input, { absent, unknown }) {
  function discovery(r, c) {
    endpoint(r, "registryUrl");
    endpoint(r, "document.document.id");
    const signatures = c.members?.("document.signatures", "list");
    if (!signatures && r.get("document.signatures") === unknown)
      r.pending.add("signatures");
    else if (!signatures?.length)
      r.errors.add("Provide a signed discovery envelope");
    for (const signature of signatures ?? [])
      for (const key of ["algorithm", "keyId", "createdAt", "digest", "value"])
        text(r, "signature " + key, signature.literal(key));
  }
  function endpoint(r, key, origin = false, local = false) {
    const value = r.get(key);
    if (value === unknown) {
      r.pending.add(key);
      return;
    }
    if (typeof value === "string" && value.trim() === value)
      try {
        const url = new URL(value);
        if (
          !url.username &&
          !url.password &&
          (!origin || url.origin === value)
        ) {
          if (url.protocol === "https:") return;
          if (
            url.protocol === "http:" &&
            ["localhost", "127.0.0.1"].includes(url.hostname)
          ) {
            if (local === true) return;
            if (local === unknown) {
              r.pending.add("allowInsecureLocalhost");
              return;
            }
          }
        }
      } catch {}
    r.errors.add(
      "Use a credential-free HTTPS " +
        (origin ? "origin" : "URL") +
        " for " +
        key,
    );
  }
  function text(r, key, value, strict = false) {
    if (value === unknown) r.pending.add(key);
    else if (
      typeof value !== "string" ||
      !value.trim() ||
      (strict &&
        (value.length > 512 ||
          /[\x00-\x1f\x7f]/.test(value) ||
          !value.isWellFormed()))
    )
      r.errors.add("Invalid " + key);
  }
  discovery(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agent-discovery diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
