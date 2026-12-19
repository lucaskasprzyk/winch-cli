// A description that changed after the take (#163): what the committed requirements.md says
// the description was, set against what the tracker holds now.

import { linesOf } from "./fields.ts";

/** The longest list of changed lines an event quotes, in characters. */
const QUOTE_LIMIT = 1000;

/** What differs between the description as taken and the description now. */
export interface DescriptionChange {
  added: string[];
  removed: string[];
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The value of the `- Description revision:` line of a requirements.md, or null. */
function takenRevision(text: string): string | null {
  const match = /^- Description revision: (.*)$/m.exec(text);
  return match === null ? null : (match[1] ?? "").trim();
}

/** The description as requirements.md quotes it (`## Description`, `> ` per line), or null. */
function takenDescription(text: string): string[] | null {
  const lines = linesOf(text);
  const at = lines.lastIndexOf("## Description");
  if (at < 0) return null;
  return lines
    .slice(at + 1)
    .filter((line) => line.startsWith(">"))
    .map((line) => (line.startsWith("> ") ? line.slice(2) : line.slice(1)));
}

/**
 * Whether the description differs from the taken `requirements.md`, and how. Null when the
 * revision is the taken one, and when the file says no revision (nothing to compare).
 */
export function descriptionChange(
  requirements: string,
  revision: string,
  description: string,
): DescriptionChange | null {
  const taken = takenRevision(requirements);
  if (taken === null || taken === oneLine(revision)) return null;
  const before = (takenDescription(requirements) ?? [])
    .map(oneLine)
    .filter((line) => line !== "" && line !== "(The item has no description.)");
  const now = linesOf(description.trim())
    .map(oneLine)
    .filter((line) => line !== "");
  return {
    added: now.filter((line) => !before.includes(line)),
    removed: before.filter((line) => !now.includes(line)),
  };
}

/** The lines as one quoted list, cut at 1000 characters; "(none)" for no line. */
export function quoted(lines: readonly string[]): string {
  if (lines.length === 0) return "(none)";
  const text = lines.map((line) => `"${line}"`).join(" ");
  return text.length <= QUOTE_LIMIT ? text : `${text.slice(0, QUOTE_LIMIT)}…`;
}

/** The reason of the stop for a description that changed after the take. */
export const DESCRIPTION_STOP = "description-changed";
