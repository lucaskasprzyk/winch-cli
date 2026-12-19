/**
 * The one test oracle for GitHub's closing keywords, shared by every test that checks what a body
 * can close: a keyword (docs.github.com, "Linking a pull request to an issue"), an optional colon
 * and optional white space before every reference form (`#3`, `GH-5`, `owner/repo#4`, an issue's
 * address), in the body's source, where Markdown escapes may stand before `#` and `:`. It is wider
 * than `closesNothing()`, which needs a colon or white space before a reference other than `#`:
 * what the oracle finds and `closesNothing()` leaves fails a test. An address counts only with a
 * digit in it, as every issue's address has one; `Fixes https://example.com` references nothing.
 */
const KEYWORD_THEN_REFERENCE =
  /(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\\?:)?\s*(?:\\?#\d|gh-\d|[\w.\\-]+\/[\w.\\-]+\\?#\d|https?\\?:[^\s]*\d)/gi;

/** Every closing keyword with its reference in a text, as written there. */
export function closings(text: string): string[] {
  return [...text.matchAll(new RegExp(KEYWORD_THEN_REFERENCE))].map(
    (match) => match[0],
  );
}

/**
 * Text that holds a keyword and a digit but no reference: paths, branches and addresses winch
 * writes into a body, which must reach it as they are.
 */
export const NO_REFERENCE = [
  "winch/7-fix-2-bugs",
  ".winch/items/7-fix-2-bugs/phases/1.md",
  "src/prefix/v2.ts",
  "test/fixtures2/a.ts",
  "resolver_v2.ts",
  "https://example.com/fix/1",
] as const;

/**
 * Closing forms that put no white space between the keyword, or its colon, and the reference;
 * each would reach a body unquoted if the white space were required.
 */
export const WITHOUT_SPACE = [
  "fixes#7",
  "Fixes:#3",
  "Fixes:acme/other#4",
  "closes:GH-5",
  "resolved:https://github.com/acme/widgets/issues/5",
] as const;
