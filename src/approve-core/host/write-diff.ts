/**
 * Red/green preview lines for write/edit approvals.
 *
 * Pure helpers only: the caller reads the old file content and hands both
 * sides to {@link buildEditDiff}. Keeping this module free of TUI/theme state
 * lets the preview logic be unit-tested without a terminal.
 */

export type DiffLineKind = "add" | "remove" | "context" | "plain" | "syntax";

export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly lineNumber?: number;
  readonly text: string;
}

function splitLines(content: string): string[] {
  if (content === "") return [];
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = normalized.split("\n");
  // A trailing newline terminates the last line, it is not an extra empty line.
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/** A single oldText -> newText edit as remove/add lines without line numbers. */
export function buildEditDiff(oldText: string, newText: string): DiffLine[] {
  const result: DiffLine[] = [];
  for (const line of splitLines(oldText)) result.push({ kind: "remove", text: line });
  for (const line of splitLines(newText)) result.push({ kind: "add", text: line });
  return result;
}

/**
 * New-content preview for a write approval, one entry per line.
 *
 * This is the whole content, deliberately without a size gate: the write
 * approval must show what will be written.
 */
export function fallbackPreview(newContent: string): DiffLine[] {
  return splitLines(newContent)
    .map((text, index) => ({
      kind: "add" as const,
      lineNumber: index + 1,
      text,
    }));
}
