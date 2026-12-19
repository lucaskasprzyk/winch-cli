import {
  type CommentContent,
  checkTable,
  type Section,
  type Table,
} from "./model.ts";

/**
 * Renders content as a GitHub-flavoured Markdown body. Every character of every string is in
 * the body as text: none becomes markup, hides a line or mentions anyone. White space at the
 * ends of a string and in runs is shown as HTML shows it, and GitHub may still turn references
 * such as `#3`, commit ids, emoji shortcodes and the repository's autolinks into links or glyphs.
 */
export function renderMarkdown(content: CommentContent): string {
  const blocks = [`### ${markdownText(content.title)}`];
  if (content.fields.length > 0) {
    blocks.push(
      content.fields
        .map(
          (field) =>
            `- **${markdownText(field.name)}:** ${markdownText(field.value)}`,
        )
        .join("\n"),
    );
  }
  for (const section of content.sections)
    blocks.push(...sectionBlocks(section));
  return `${blocks.join("\n\n")}\n`;
}

function sectionBlocks(section: Section): string[] {
  const body: string[] = [];
  if (section.lines.length > 0) {
    body.push(
      section.lines.map((line) => `- ${markdownText(line)}`).join("\n"),
    );
  }
  if (section.table !== undefined) body.push(...tableBlock(section.table));
  if (section.collapsed === true) {
    // `<details>` opens an HTML block that runs to the next blank line, so the summary is
    // HTML, not Markdown, and must stay on its one line.
    return [
      `<details>\n<summary>${htmlText(section.heading)}</summary>`,
      ...body,
      "</details>",
    ];
  }
  return [`#### ${markdownText(section.heading)}`, ...body];
}

function tableBlock(table: Table): string[] {
  checkTable(table);
  if (table.columns.length === 0) return [];
  const line = (cells: string[]) =>
    `| ${cells.map((cell) => markdownText(cell)).join(" | ")} |`;
  return [
    [
      line(table.columns),
      `| ${table.columns.map(() => "---").join(" | ")} |`,
      ...table.rows.map(line),
    ].join("\n"),
  ];
}

// Characters that open or close an inline construct anywhere in a line: escapes, code,
// emphasis, strikethrough, links and images, HTML and autolinks, entities, headings' closing
// sequence and table cells.
// The `:` is escaped, and the `.` after `www` below, because GFM turns a URL in text into a
// link taken from the raw source, escapes included, so a backslash inside it would show.
const INLINE_SPECIAL = /[\\`*_~[\]!<>&#|:]/g;
const WWW_DOT = /(?<=www)\./gi;
// GitHub turns `@name` into a mention, which notifies that account, and `a@b.c` into a mail
// link after rendering; a backslash or a character reference before the `@` stops neither,
// an element around it stops both. GitHub's math takes text between dollar signs even when
// they are escaped; an element around each `$` keeps it text.
const AT = "<span>@</span>";
const DOLLAR = "<span>$</span>";
// What CommonMark counts as Unicode white space. After `**` it keeps the bold from opening;
// at the start of a list item a space or tab would start a code block.
const LEADING_WHITE_SPACE = /^[\p{Zs}\t\n\f\r]/u;

/**
 * A plain string as Markdown text that renders as text, with every character of it and no
 * markup, as `renderMarkdown` promises. A line break becomes `<br>`, so a string never starts
 * a source line of its own; only its first character follows the renderer's own prefix and
 * could open a block there.
 */
function markdownText(text: string): string {
  return lines(text)
    .map((line, index) => {
      const escaped = line
        .replace(INLINE_SPECIAL, "\\$&")
        .replace(WWW_DOT, "\\.")
        .replaceAll("@", AT)
        .replaceAll("$", DOLLAR);
      return index === 0 ? escapeBlockStart(escaped) : escaped;
    })
    .join("<br>");
}

function escapeBlockStart(text: string): string {
  // A character reference is text to the block parser and to the emphasis rules.
  const space = LEADING_WHITE_SPACE.exec(text)?.[0];
  if (space !== undefined) {
    return `&#${space.codePointAt(0)};${text.slice(space.length)}`;
  }
  // A list marker, a thematic break or a setext underline.
  if (/^[-+=]/.test(text)) return `\\${text}`;
  // An ordered list marker.
  return text.replace(/^(\d+)([.)])/, "$1\\$2");
}

function htmlText(text: string): string {
  return lines(text)
    .map((line) =>
      line
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("@", AT)
        .replaceAll("$", DOLLAR),
    )
    .join("<br>");
}

const PUNCTUATION = "[!-/:-@[-`{-~]";
const REFERENCES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
};
const WRITTEN = `<span>([@$])</span>|<br>|&#(\\d+);|&(${Object.keys(REFERENCES).join("|")});`;
const IN_HTML = new RegExp(WRITTEN, "g");
const IN_MARKDOWN = new RegExp(`${WRITTEN}|\\\\(${PUNCTUATION})`, "g");

/**
 * The inverse of what this file does to a string: a body back as the text it shows, for a reader
 * that looks for something in it. It stands here because it has to know every form written above.
 * The source lines stay, so a line break inside a string is a space; the prefixes of lines stay.
 */
export function shownText(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) =>
      // A summary is HTML, where a backslash is text.
      line.replace(
        line.startsWith("<summary>") ? IN_HTML : IN_MARKDOWN,
        (
          _written,
          spanned?: string,
          code?: string,
          name?: string,
          escaped?: string,
        ) =>
          spanned ??
          (code !== undefined
            ? String.fromCodePoint(Math.min(Number(code), 0x10ffff))
            : name !== undefined
              ? (REFERENCES[name] as string)
              : typeof escaped === "string"
                ? escaped
                : " "),
      ),
    )
    .join("\n");
}

function lines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}
