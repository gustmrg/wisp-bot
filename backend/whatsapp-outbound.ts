/** Outbound stability primitives for WhatsApp sockets: FIFO echo tracker, send queue, and chunking (ADR 053). */

export const DEFAULT_WHATSAPP_MAX_MESSAGE_LENGTH = 4096;
export const DEFAULT_WHATSAPP_SEND_TIMEOUT_MS = 60_000;
export const DEFAULT_WHATSAPP_OUTBOUND_ID_CAP = 512;

/**
 * Bounded FIFO tracker of recently sent WhatsApp message IDs so inbound
 * `fromMe` echoes can be dropped without unbounded memory growth.
 */
export class OutboundIdTracker {
  private readonly maxSize: number;
  private readonly ids = new Set<string>();

  constructor(maxSize = DEFAULT_WHATSAPP_OUTBOUND_ID_CAP) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new RangeError("OutboundIdTracker maxSize must be a positive integer.");
    }
    this.maxSize = maxSize;
  }

  remember(id: string | undefined | null): void {
    if (!id) return;
    this.ids.add(id);
    while (this.ids.size > this.maxSize) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
  }

  has(id: string | undefined | null): boolean {
    return Boolean(id) && this.ids.has(id!);
  }

  size(): number {
    return this.ids.size;
  }

  clear(): void {
    this.ids.clear();
  }
}

/**
 * Serializes all outbound calls on a single Baileys socket and bounds each call
 * with a timeout so overlapping sends cannot misroute across chats and hung
 * uploads fail cleanly.
 */
export class SerializedSendQueue {
  private chain: Promise<void> = Promise.resolve();
  private readonly defaultTimeoutMs: number;

  constructor(defaultTimeoutMs = DEFAULT_WHATSAPP_SEND_TIMEOUT_MS) {
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  enqueue<T>(operation: () => Promise<T>, timeoutMs = this.defaultTimeoutMs): Promise<T> {
    const run = async (): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          operation(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`WhatsApp send timed out after ${Math.round(timeoutMs / 1000)}s.`));
            }, timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    const result = this.chain.then(run, run);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/** Splits a message into chunks within WhatsApp's character limit, preferring line then word boundaries. */
export function splitWhatsAppMessage(text: string, maxLength = DEFAULT_WHATSAPP_MAX_MESSAGE_LENGTH): string[] {
  const normalized = String(text ?? "");
  if (!normalized) return [];
  if (!Number.isFinite(maxLength) || maxLength < 1 || normalized.length <= maxLength) {
    return [normalized];
  }

  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf("\n", maxLength);
    if (splitAt < Math.floor(maxLength / 2)) {
      splitAt = remaining.lastIndexOf(" ", maxLength);
    }
    if (splitAt < 1) splitAt = maxLength;

    const head = remaining.slice(0, splitAt).trimEnd();
    if (head) chunks.push(head);
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
