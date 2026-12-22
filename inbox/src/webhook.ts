import type { AgentInboxEvent } from "./types";
import {
  AgentInboxVerificationError,
  AgentInboxConflict,
  bound,
  text,
} from "./rules";
export function createAgentInboxWebhookHandler(
  ingest: (event: AgentInboxEvent) => Promise<unknown>,
  options: {
    source: string;
    eventIdHeader?: string;
    kindHeader?: string;
    maxBodyBytes?: number;
    timeoutMs?: number;
  },
) {
  const {
    source,
    eventIdHeader = "x-event-id",
    kindHeader = "x-event-type",
  } = options;
  text(source);
  const cap = bound(options.maxBodyBytes ?? 1048576, 1, 1048576),
    timeout = bound(options.timeoutMs ?? 10000, 1, 60000);
  return async (request: Request): Promise<Response> => {
    const reader = request.body?.getReader();
    let done = false;
    const deadline = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(timeout),
    ]);
    const cancel = () => {
      void reader?.cancel().catch(() => {});
    };
    deadline.addEventListener("abort", cancel, { once: true });
    try {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const length = request.headers.get("content-length");
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > cap))
        return new Response(null, { status: 413 });
      const eventId = request.headers.get(eventIdHeader),
        kind = request.headers.get(kindHeader);
      if (!eventId || !kind) return new Response(null, { status: 400 });
      const body = new Uint8Array(cap);
      let size = 0,
        chunks = 0;
      while (reader) {
        deadline.throwIfAborted();
        const part = await reader.read();
        deadline.throwIfAborted();
        if (part.done) break;
        if (++chunks > 16384 || part.value.byteLength > cap - size)
          return new Response(null, { status: 413 });
        body.set(part.value, size);
        size += part.value.byteLength;
      }
      done = true;
      if (length !== null && Number(length) !== size)
        return new Response(null, { status: 400 });
      deadline.throwIfAborted();
      await ingest({
        source,
        eventId,
        kind,
        body: body.slice(0, size),
        headers: new Headers(request.headers),
      });
      return new Response(null, { status: 202 });
    } catch (e) {
      return new Response(null, {
        status:
          e instanceof AgentInboxVerificationError
            ? 401
            : e instanceof AgentInboxConflict
              ? 409
              : deadline.aborted
                ? 408
                : 503,
      });
    } finally {
      deadline.removeEventListener("abort", cancel);
      if (!done) cancel();
      reader?.releaseLock();
    }
  };
}
