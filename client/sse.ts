export interface SseMessage {
  id?: string;
  event: string;
  data: string;
}

/**
 * Reads a server-sent event stream until it ends, calling `onMessage` for each
 * event. Comments (keep-alives) call `onActivity` only, and a block with only
 * an `id` calls `onLastEventId`: it moves the cursor without being an event.
 */
export async function readServerSentEvents(
  body: ReadableStream<Uint8Array>,
  onMessage: (message: SseMessage) => void,
  onActivity: () => void = () => undefined,
  onLastEventId: (id: string) => void = () => undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    await body.cancel().catch(() => undefined);
    return;
  }
  const decoder = new TextDecoder();
  const reader = body.getReader();
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  let buffer = "";
  let fields: { id?: string; event?: string; data: string[] } = { data: [] };
  const dispatch = (): void => {
    if (fields.data.length > 0 || fields.event) {
      onMessage({
        ...(fields.id === undefined ? {} : { id: fields.id }),
        event: fields.event ?? "message",
        data: fields.data.join("\n"),
      });
    } else if (fields.id !== undefined) {
      onLastEventId(fields.id);
    }
    fields = { data: [] };
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity();
      buffer += decoder.decode(value, { stream: true });
      let offset = 0;
      for (;;) {
        const newline = buffer.indexOf("\n", offset);
        if (newline < 0) break;
        const lineEnd = newline > offset && buffer.charCodeAt(newline - 1) === 13 ? newline - 1 : newline;
        const line = buffer.slice(offset, lineEnd);
        offset = newline + 1;
        if (line === "") {
          dispatch();
          continue;
        }
        if (line.charCodeAt(0) === 58) continue;
        const separator = line.indexOf(":");
        const name = separator < 0 ? line : line.slice(0, separator);
        const valueStart = separator + 1;
        const fieldValue =
          separator < 0 ? "" : line.charCodeAt(valueStart) === 32 ? line.slice(valueStart + 1) : line.slice(valueStart);
        if (name === "id") fields.id = fieldValue;
        else if (name === "event") fields.event = fieldValue;
        else if (name === "data") fields.data.push(fieldValue);
      }
      if (offset > 0) buffer = offset === buffer.length ? "" : buffer.slice(offset);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
