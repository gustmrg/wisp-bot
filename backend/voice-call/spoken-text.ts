/** A sentence longer than this is spoken in parts, cut at a comma or a space. */
const MAX_SENTENCE_CHARS = 240;
const FENCE = "```";

/**
 * Splits a reply that streams in as text deltas into sentences to speak, so
 * the Wisp starts talking before the reply is complete. Markdown is reduced
 * to what reads well aloud and code blocks are skipped.
 */
export class SentenceSplitter {
  private buffer = "";
  private inCode = false;

  push(delta: string): string[] {
    this.buffer += delta;
    return this.take(false);
  }

  /** Whatever is left once the reply is complete. */
  flush(): string[] {
    return this.take(true);
  }

  /** Speakable text still buffered mid-sentence, for live captions while the reply streams. */
  preview(): string {
    if (this.inCode || !this.buffer) return "";
    const fence = this.buffer.indexOf(FENCE);
    const visible = fence < 0 ? this.buffer.replace(/`{1,2}$/, "") : this.buffer.slice(0, fence);
    return speakable(visible);
  }

  private take(final: boolean): string[] {
    const sentences: string[] = [];
    const emit = (text: string): void => {
      const spoken = speakable(text);
      if (spoken) sentences.push(spoken);
    };
    for (;;) {
      if (this.inCode) {
        const close = this.buffer.indexOf(FENCE);
        if (close < 0) {
          // Keep only what could be the start of the closing fence.
          this.buffer = final ? "" : this.buffer.slice(-(FENCE.length - 1));
          return sentences;
        }
        this.buffer = this.buffer.slice(close + FENCE.length).replace(/^[^\n]*\n?/, "");
        this.inCode = false;
        continue;
      }
      const fence = this.buffer.indexOf(FENCE);
      const searchable = fence < 0 ? this.buffer : this.buffer.slice(0, fence);
      const end = sentenceEnd(searchable);
      if (end > 0) {
        emit(this.buffer.slice(0, end));
        this.buffer = this.buffer.slice(end);
        continue;
      }
      if (fence >= 0) {
        emit(this.buffer.slice(0, fence));
        this.buffer = this.buffer.slice(fence + FENCE.length);
        this.inCode = true;
        continue;
      }
      if (final) {
        emit(this.buffer);
        this.buffer = "";
        return sentences;
      }
      if (this.buffer.length > MAX_SENTENCE_CHARS) {
        const cut = longSentenceCut(this.buffer);
        emit(this.buffer.slice(0, cut));
        this.buffer = this.buffer.slice(cut);
        continue;
      }
      return sentences;
    }
  }
}

/**
 * Index just past the first sentence end that is followed by whitespace, or
 * past a line break. A period right after a digit does not end one, so list
 * numbers and amounts stay with their sentence.
 */
function sentenceEnd(text: string): number {
  const match = /(?<!\d)[.!?…]+(?=\s)|[!?…]+(?=\s)|\n/.exec(text);
  return match ? match.index + match[0].length : -1;
}

function longSentenceCut(text: string): number {
  const head = text.slice(0, MAX_SENTENCE_CHARS);
  const comma = head.lastIndexOf(", ");
  if (comma > MAX_SENTENCE_CHARS / 2) return comma + 1;
  const space = head.lastIndexOf(" ");
  return space > 0 ? space : MAX_SENTENCE_CHARS;
}

/** Reduces markdown to plain words: no markers, link targets, addresses, or table rules. */
export function speakable(text: string): string {
  const spoken = text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(^|\W)[*_](\S.*?\S|\S)[*_](?=\W|$)/g, "$1$2")
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : "";
}
