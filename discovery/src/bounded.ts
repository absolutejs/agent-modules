export function limit(n: number, max: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > max)
    throw Error("Invalid discovery limit");
  return n;
}
export async function deadline<T>(
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limit(ms, 60000));
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) =>
        controller.signal.addEventListener(
          "abort",
          () => reject(Error("Discovery deadline exceeded")),
          { once: true },
        ),
      ),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
export async function readJson(
  response: Request | Response,
  max: number,
  signal: AbortSignal,
) {
  const reader = response.body?.getReader();
  if (!reader) throw Error("Missing discovery body");
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let done = false;
  try {
    signal.throwIfAborted();
    if (response instanceof Response && (!response.ok || response.redirected))
      throw Error("Discovery request failed");
    if (
      response instanceof Response &&
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    )
      throw Error("Discovery response is not JSON");
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > max))
      throw RangeError();
    const bytes = new Uint8Array(limit(max, 262144));
    let n = 0,
      count = 0;
    while (true) {
      const p = await reader.read();
      signal.throwIfAborted();
      if (p.done) break;
      if (++count > 8192 || p.value.byteLength > max - n) throw RangeError();
      bytes.set(p.value, n);
      n += p.value.byteLength;
    }
    done = true;
    try {
      return JSON.parse(
        new TextDecoder("utf8", { fatal: true }).decode(bytes.subarray(0, n)),
      );
    } catch {
      throw Error("Invalid discovery JSON");
    }
  } finally {
    if (!done) cancel();
    reader.releaseLock();
    signal.removeEventListener("abort", cancel);
  }
}
