// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/agent-inbox", name: "createAgentInboxWebhookHandler" },
];
function inspect(input, { absent, unknown }) {
  function inbox(r, c) {
    const ingest = c.argumentCallback?.(0);
    if (ingest === unknown) r.pending.add("ingest");
    else if (ingest !== true) r.errors.add("Provide an ingest callback");
    const get = (key) => c.argumentLiteral(1, key);
    text(r, "source", get("source"), true);
    for (const key of ["maxBodyBytes", "timeoutMs"])
      if (get(key) !== absent)
        bound(r, key, get(key), key === "timeoutMs" ? 60000 : 1048576);
    for (const key of ["eventIdHeader", "kindHeader"]) {
      const header = get(key);
      if (header === unknown) r.pending.add(key);
      else if (
        header !== absent &&
        (typeof header !== "string" ||
          !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(header))
      )
        r.errors.add("Invalid " + key);
    }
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
  inbox(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agent-inbox diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
