import type { ReactNode } from "react";

import { fileMentionRanges } from "../../shared/file-mentions";

const FILE_MENTION_CHIP = "inline rounded-[5px] bg-foreground/[0.08] px-1 py-px font-medium text-inherit";

/** Plain text with `@` mentions of workspace or project files set apart as chips. */
export function FileMentionedText({ text }: { text: string }) {
  const ranges = fileMentionRanges(text);
  if (!ranges.length) return text;
  const parts: ReactNode[] = [];
  let from = 0;
  for (const { start, end, path } of ranges) {
    parts.push(text.slice(from, start));
    parts.push(
      <span key={start} className={FILE_MENTION_CHIP} title={path}>
        {text.slice(start, end)}
      </span>,
    );
    from = end;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}
