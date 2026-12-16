import { render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MarkdownView, splitMarkdownBlocks } from "@/components/markdown-view";

const sample = `Sim! Dentro do ambiente eu consigo usar ferramentas:

| Ferramenta | O que faz | Como usar |
|------------|----------|------------|
| **\`ls\`** | lista o conteúdo de um diretório | \`ls({ path: "src" })\` |
| **\`grep\`** | busca texto | \`grep({ pattern: "async" })\` |

- **negrito** em lista
- item com \`código inline\`

\`\`\`ts
const x = 1;
\`\`\`

### Heading

> citação

Parágrafo com [link](https://example.com) e quebra de linha simples
na segunda linha.`;

describe("MarkdownView static render", () => {
  it("renders GFM tables, lists, code, headings, quotes and breaks", () => {
    const html = renderToStaticMarkup(<MarkdownView text={sample} />);
    expect(html).toContain("<table");
    expect(html).toContain("<th");
    expect((html.match(/<strong class="font-semibold">/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(html).toContain("<ul");
    expect(html).toContain("<pre");
    expect(html).toContain("<h3");
    expect(html).toContain("<blockquote");
    expect(html).toContain('href="https://example.com" target="_blank" rel="noreferrer noopener"');
    expect(html).toContain("<br");
  });

  it("keeps loose ordered-list markers with their first paragraph", () => {
    const html = renderToStaticMarkup(<MarkdownView text={"1. First item\n\n2. Second item"} />);

    expect(html).toContain("[&amp;&gt;p]:my-0");
    expect(html).toContain("[&amp;&gt;p:first-child]:inline");
    expect(html).toContain(">First item</p>");
    expect(html).toContain(">Second item</p>");
  });

  it("keeps fenced code blocks with internal blank lines intact", () => {
    const text = "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter";
    const blocks = splitMarkdownBlocks(text);
    expect(blocks).toEqual(["Intro", "```ts\nconst a = 1;\n\nconst b = 2;\n```", "After"]);

    const html = renderToStaticMarkup(<MarkdownView text={text} />);
    expect(html).toContain("<pre");
    expect(html).toContain("const a = 1;\n\nconst b = 2;");
    expect(html).toContain(">After</p>");
  });

  it("keeps tilde fences and unclosed streaming fences intact", () => {
    const closed = "Intro\n\n~~~\nline 1\n\nline 2\n~~~\n\nDone";
    expect(splitMarkdownBlocks(closed)).toEqual(["Intro", "~~~\nline 1\n\nline 2\n~~~", "Done"]);

    const unclosed = "Intro\n\n```py\ndef f():\n\n    return 1";
    expect(splitMarkdownBlocks(unclosed)).toEqual(["Intro", "```py\ndef f():\n\n    return 1"]);
  });

  it("falls back to single-pass when reference links or footnotes exist", () => {
    const text = "See [Wisp][home] for details.\n\nMore text.\n\n[home]: https://example.com";
    expect(splitMarkdownBlocks(text)).toEqual([text]);

    const html = renderToStaticMarkup(<MarkdownView text={text} />);
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain(">Wisp</a>");
  });

  it("splits independent blocks around GFM tables and preserves single line breaks", () => {
    const text = "First line\nsecond line\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nTail";
    expect(splitMarkdownBlocks(text)).toEqual(["First line\nsecond line", "| A | B |\n|---|---|\n| 1 | 2 |", "Tail"]);

    const html = renderToStaticMarkup(<MarkdownView text={text} />);
    expect(html).toContain("<br/>");
    expect(html).toContain("<table");
    expect(html).toContain(">Tail</p>");
  });

  it("keeps loose lists and indented continuations in one block", () => {
    const loose = "1. First\n\n2. Second\n\nParagraph after";
    expect(splitMarkdownBlocks(loose)).toEqual(["1. First\n\n2. Second", "Paragraph after"]);

    const indented = "- Item one\n\n  Continued paragraph\n\n- Item two";
    expect(splitMarkdownBlocks(indented)).toEqual([indented]);
  });

  it("updates incrementally while preserving completed block DOM nodes during streaming", () => {
    const { container, rerender } = render(<MarkdownView text={"First paragraph.\n\nSecond"} />);
    const firstParagraph = container.querySelector("p");
    expect(firstParagraph?.textContent).toBe("First paragraph.");

    rerender(<MarkdownView text={"First paragraph.\n\nSecond paragraph streaming..."} />);
    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]).toBe(firstParagraph);
    expect(paragraphs[1]?.textContent).toBe("Second paragraph streaming...");
  });
});
