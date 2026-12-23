import type { TextEdit } from "./apply-text-edits.js";

/**
 * Add entry lines at the end of the `flashcards:` sub-block.
 *
 * `insertAt` is just past a line break when another line follows the block
 * (e.g. a sibling property), so the new lines must end with one. Otherwise it
 * is the end of the block's last line, so they must start with one.
 */
export function insertCardEntries(
  markdown: string,
  insertAt: number,
  entryLines: string[],
): TextEdit {
  const lineBreak = /\r?\n$/.exec(
    markdown.slice(Math.max(0, insertAt - 2), insertAt),
  )?.[0];
  const text = lineBreak
    ? entryLines.map((line) => `${line}${lineBreak}`).join("")
    : `\n${entryLines.join("\n")}`;
  return { end: insertAt, start: insertAt, text };
}
