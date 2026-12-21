import { describe, expect, it } from "vitest";

import { SentenceSplitter } from "../backend/voice-call/spoken-text.js";

function split(deltas: ReadonlyArray<string>): string[] {
  const splitter = new SentenceSplitter();
  return [...deltas.flatMap((delta) => splitter.push(delta)), ...splitter.flush()];
}

describe("SentenceSplitter", () => {
  it("releases each sentence as soon as it ends, across deltas", () => {
    const splitter = new SentenceSplitter();

    expect(splitter.push("Amanhã você tem reu")).toEqual([]);
    expect(splitter.push("nião às 9h. Quer um lem")).toEqual(["Amanhã você tem reunião às 9h."]);
    expect(splitter.flush()).toEqual(["Quer um lem"]);
  });

  it("reads markdown as plain words and skips code blocks", () => {
    expect(
      split([
        "## Resumo\n1. Compre **pão** e veja [o site](https://example.test).\n",
        "Rode isto:\n```sh\nnpm run build\n```\nPronto, custa R$ 2.50 hoje.",
      ]),
    ).toEqual(["Resumo", "Compre pão e veja o site.", "Rode isto:", "Pronto, custa R$ 2.50 hoje."]);
  });

  it("cuts a sentence that never ends at a comma", () => {
    const long = `${"palavra ".repeat(20)}, e então ${"mais ".repeat(40)}`;

    const [first] = new SentenceSplitter().push(long);

    expect(first).toBe(`${"palavra ".repeat(20).trim()} ,`);
  });

  it("previews speakable buffered text mid-sentence while skipping open code blocks", () => {
    const splitter = new SentenceSplitter();

    splitter.push("Vou conferir **agora**");
    expect(splitter.preview()).toBe("Vou conferir agora");

    splitter.push(".\n```ts\nconst x = 1;");
    expect(splitter.preview()).toBe("");

    splitter.push("\n```\nPronto");
    expect(splitter.preview()).toBe("Pronto");
  });
});
