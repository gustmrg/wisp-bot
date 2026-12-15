import { memo, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { cn } from "@/lib/utils";
import { MENTION_ATTRIBUTE, remarkWispMentions, WispMention, type WispMentions } from "@/components/wisp-mention";

const markdownComponents: Components = {
  // The main process opens new-window links in the system browser (web and mail links only).
  a: ({ node: _node, ...props }) => (
    <a className="text-blue underline underline-offset-2" {...props} target="_blank" rel="noreferrer noopener" />
  ),
  blockquote: ({ node: _node, ...props }) => (
    <blockquote
      className="my-1.5 border-l-2 border-black/15 pl-2.5 text-dim first:mt-0 last:mb-0 dark:border-white/15"
      {...props}
    />
  ),
  code: ({ node: _node, ...props }) => (
    <code className="rounded-[4px] bg-black/[0.05] px-[5px] py-px font-mono text-sm dark:bg-white/[0.08]" {...props} />
  ),
  pre: ({ node: _node, ...props }) => (
    <pre
      className={cn(
        "my-1.5 overflow-x-auto rounded-lg bg-black/[0.055] p-2.5 leading-[1.5] first:mt-0 last:mb-0 dark:bg-white/[0.07]",
        "[&>code]:rounded-none [&>code]:bg-transparent [&>code]:p-0",
      )}
      {...props}
    />
  ),
  h1: ({ node: _node, ...props }) => (
    <h1 className="mb-1 mt-2.5 text-md font-semibold first:mt-0 last:mb-0" {...props} />
  ),
  h2: ({ node: _node, ...props }) => (
    <h2 className="mb-1 mt-2.5 text-base font-semibold first:mt-0 last:mb-0" {...props} />
  ),
  h3: ({ node: _node, ...props }) => (
    <h3 className="mb-1 mt-2 text-base font-semibold first:mt-0 last:mb-0" {...props} />
  ),
  h4: ({ node: _node, ...props }) => (
    <h4 className="mb-1 mt-2 text-base font-semibold first:mt-0 last:mb-0" {...props} />
  ),
  h5: ({ node: _node, ...props }) => (
    <h5 className="mb-1 mt-2 text-base font-semibold first:mt-0 last:mb-0" {...props} />
  ),
  h6: ({ node: _node, ...props }) => (
    <h6 className="mb-1 mt-2 text-base font-semibold first:mt-0 last:mb-0" {...props} />
  ),
  img: ({ node: _node, ...props }) => <img className="max-w-full rounded-lg" {...props} />,
  ol: ({ node: _node, ...props }) => (
    <ol className="my-1.5 ml-5 list-decimal space-y-0.5 first:mt-0 last:mb-0" {...props} />
  ),
  ul: ({ node: _node, ...props }) => (
    <ul className="my-1.5 ml-5 list-disc space-y-0.5 first:mt-0 last:mb-0" {...props} />
  ),
  li: ({ node: _node, ...props }) => <li className="pl-1 [&>p]:my-0 [&>p:first-child]:inline" {...props} />,
  p: ({ node: _node, ...props }) => <p className="my-1.5 first:mt-0 last:mb-0" {...props} />,
  hr: ({ node: _node, ...props }) => <hr className="my-2.5 border-black/[0.08] dark:border-white/[0.08]" {...props} />,
  strong: ({ node: _node, ...props }) => <strong className="font-semibold" {...props} />,
  table: ({ node: _node, ...props }) => (
    <div className="my-2 overflow-x-auto first:mt-0 last:mb-0">
      <table className="w-full border-collapse text-left" {...props} />
    </div>
  ),
  th: ({ node: _node, ...props }) => (
    <th
      className="border-b border-black/20 px-2 py-1 font-semibold whitespace-nowrap dark:border-white/20"
      {...props}
    />
  ),
  td: ({ node: _node, ...props }) => (
    <td className="border-b border-black/[0.07] px-2 py-1 align-top dark:border-white/[0.07]" {...props} />
  ),
};

const DEFAULT_PLUGINS = [remarkGfm, remarkBreaks];
const BLANK_LINE_BREAK = /\r?\n[ \t]*\r?\n/;
const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const INDENTED_FENCE = /^(?:[ ]{4,}|\t)[ \t]*(?:`{3,}|~{3,})/;
const FENCE_CLOSE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const LIST_ITEM = /^[ ]{0,3}(?:[-+*](?:[ \t]+|$)|\d{1,9}[.)](?:[ \t]+|$))/;
const INDENTED_CONTINUATION = /^(?:[ ]{2,}|\t)/;
const REFERENCE_DEF = /^[ ]{0,3}\[[^\]]+\]:/;
const MULTILINE_HTML_OPEN = /^[ ]{0,3}(?:<(?:pre|script|style|textarea)(?:[\s>]|$)|<!--|<\?|<![A-Za-z]|<!\[CDATA\[)/i;

/**
 * Splits a Markdown document into independent top-level blocks at safe blank-line
 * boundaries so completed blocks can be memoized while the final block streams.
 * Falls back to a single block when document-wide constructs (reference links,
 * footnotes, multi-line HTML blocks, or indented fences inside lists) are present.
 */
export function splitMarkdownBlocks(text: string): ReadonlyArray<string> {
  if (!text || !BLANK_LINE_BREAK.test(text)) return [text];

  const lines = text.split(/\r?\n/);
  const blocks: string[] = [];
  let blockStart = 0;
  let fence: { char: "`" | "~"; len: number } | null = null;
  let inList = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (fence) {
      const closeMatch = FENCE_CLOSE.exec(line);
      if (closeMatch && closeMatch[1]![0] === fence.char && closeMatch[1]!.length >= fence.len) {
        fence = null;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2] ?? "";
      // Backtick info strings cannot contain backticks in CommonMark (inline code span).
      if (marker[0] === "~" || !info.includes("`")) {
        fence = { char: marker[0] as "`" | "~", len: marker.length };
        continue;
      }
    }

    if (inList && INDENTED_FENCE.test(line)) return [text];
    if (REFERENCE_DEF.test(line) || MULTILINE_HTML_OPEN.test(line)) return [text];

    if (line.trim() === "") {
      // Skip consecutive blank lines to inspect what follows them.
      let nextIndex = i + 1;
      while (nextIndex < lines.length && lines[nextIndex]!.trim() === "") {
        nextIndex += 1;
      }
      if (nextIndex >= lines.length) break;

      const nextLine = lines[nextIndex]!;
      const continuesList = INDENTED_CONTINUATION.test(nextLine) || (inList && LIST_ITEM.test(nextLine));

      if (!continuesList && i > blockStart) {
        blocks.push(lines.slice(blockStart, i).join("\n"));
        blockStart = nextIndex;
        inList = false;
      }
      i = nextIndex - 1;
      continue;
    }

    if (LIST_ITEM.test(line)) {
      inList = true;
    } else if (!INDENTED_CONTINUATION.test(line)) {
      inList = false;
    }
  }

  // An unclosed fence at the end of the document stays in the final streaming block.
  if (blockStart === 0) return [text];
  blocks.push(lines.slice(blockStart).join("\n"));
  return blocks;
}

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  plugins,
  components,
}: {
  text: string;
  plugins: Parameters<typeof ReactMarkdown>[0]["remarkPlugins"];
  components: Components;
}) {
  return (
    <ReactMarkdown remarkPlugins={plugins} components={components}>
      {text}
    </ReactMarkdown>
  );
});

/**
 * Renders Markdown; given a circle's `mentions`, its prose's `@` mentions of members are set apart.
 * Completed top-level blocks are memoized independently so streaming deltas only re-parse the last block.
 */
const MarkdownView = memo(function MarkdownView({ text, mentions }: { text: string; mentions?: WispMentions }) {
  const { plugins, components } = useMemo(() => {
    if (!mentions?.members.length) return { plugins: DEFAULT_PLUGINS, components: markdownComponents };
    const withMentions: Components = {
      ...markdownComponents,
      span: ({ node: _node, ...props }) => {
        const memberId = (props as Record<string, unknown>)[MENTION_ATTRIBUTE];
        if (typeof memberId !== "string") return <span {...props} />;
        return (
          <WispMention memberId={memberId} mentions={mentions}>
            {props.children}
          </WispMention>
        );
      },
    };
    return { plugins: [remarkGfm, remarkBreaks, remarkWispMentions(mentions.members)], components: withMentions };
  }, [mentions]);
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);
  if (blocks.length === 1) {
    return <MarkdownBlock text={blocks[0]!} plugins={plugins} components={components} />;
  }
  return (
    <>
      {blocks.map((block, index) => (
        <MarkdownBlock key={index} text={block} plugins={plugins} components={components} />
      ))}
    </>
  );
});

export { MarkdownView };
