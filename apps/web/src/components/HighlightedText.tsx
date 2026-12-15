import type { HighlightRange } from "@taxi/contracts";
import type { ReactNode } from "react";

/**
 * Безопасная подсветка совпадений: режет строку на обычные текстовые узлы React и <mark>,
 * НИКОГДА не используя dangerouslySetInnerHTML (данные OSM редактируют любые пользователи интернета).
 */
export function HighlightedText({ text, ranges }: { text: string; ranges: readonly HighlightRange[] }) {
  if (!ranges.length) return <>{text}</>;

  const parts: ReactNode[] = [];
  let cursor = 0;

  for (const [rawStart, rawEnd] of ranges) {
    const start = Math.max(cursor, Math.min(text.length, rawStart));
    const end = Math.max(start, Math.min(text.length, rawEnd));
    if (start > cursor) {
      parts.push(text.slice(cursor, start));
    }
    if (end > start) {
      parts.push(
        <mark key={`${start}-${end}`} className="hl-mark">
          {text.slice(start, end)}
        </mark>,
      );
    }
    cursor = end;
  }

  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }

  return <>{parts}</>;
}
