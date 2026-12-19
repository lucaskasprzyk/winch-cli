import MarkdownIt from "markdown-it";
import { withoutComments as asTaken } from "../../src/fields.ts";

// What a person sees of a topic's file on GitHub, and made-up texts to compare it with what a
// reader takes from the same file (#129). The parser knows CommonMark, tables and strikethrough;
// it does not know footnotes, alerts, task lists or the tags GitHub takes out.

/** A heading of level 1 to 3 outside lists and quotes, and what stands under it. */
export interface Shown {
  heading: string;
  /** The list items, at any depth, outside quotes. */
  items: string[];
  /** The numbered words (`w7`) of the text. */
  words: string[];
}

/** What a reader gives of a section; `whole` when `words` are all it has. */
export interface Given extends Shown {
  whole?: boolean;
}

/**
 * A line of `=` with an underline below it. The readers take it for no heading, and titles made
 * only of such marks are out of scope of #129: the generated tests leave these texts out.
 */
export const UNDERLINED_MARKS = /^ {0,3}=+\n {0,3}(?:=+|-+)$/m;

/**
 * Whether a draft's reader loses a word only because the take pairs a lone backtick with one of a
 * code span in a later block, as in "a ` b" right above "- c `<!-- d -->` e": a comment a person
 * sees as code is then dropped. A blank line above the span ends that pairing. The cause is
 * `withoutComments()` in src/fields.ts, out of scope of #129, so the generated test leaves this
 * difference out.
 */
export function isDroppedCode(difference: string, markdown: string): boolean {
  const lost = / the reader does not give (w\d+)$/.exec(difference)?.[1];
  const span = markdown.indexOf(`\`<!-- ${lost} `);
  if (lost === undefined || span === -1) return false;
  const line = markdown.lastIndexOf("\n", span);
  const apart = `${markdown.slice(0, line)}\n${markdown.slice(line)}`;
  return wordsOf(asTaken(apart)).includes(lost);
}

const page = new MarkdownIt({ html: true });
const asText = new MarkdownIt({ html: false });

function plain(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** A line of a file as it looks when nothing of it is hidden: raw HTML stays as it is written. */
export function rendered(line: string): string {
  return plain(asText.renderInline(line));
}

export function wordsOf(text: string): string[] {
  return text.match(/w\d+/g) ?? [];
}

/** The HTML without what a browser takes for a comment: `<?` and `<!X` are one up to a `>`. */
function withoutComments(html: string): string {
  let out = "";
  let from = 0;
  const start = /<!--|<[!?]/g;
  for (let match = start.exec(html); match; match = start.exec(html)) {
    const end = match[0] === "<!--" ? "-->" : ">";
    const at = html.indexOf(end, match.index + 2);
    out += html.slice(from, match.index);
    if (at === -1) return out;
    from = at + end.length;
    start.lastIndex = from;
  }
  return out + html.slice(from);
}

/**
 * The page. What stands in a `<details>` that is closed before the next heading counts as seen,
 * because a person can open it; one that a heading or the end finds open hides what follows it.
 */
function shownPage(markdown: string): Shown[] {
  const html = withoutComments(page.render(markdown));
  const found: Shown[] = [{ heading: "", items: [], words: [] }];
  let text = "";
  let heading: string | null = null;
  let item: string | null = null;
  let lists = 0;
  let quotes = 0;
  /** Where the text was when the outermost open fold began, and how many are open. */
  let folds = 0;
  let before = { text: "", items: 0 };
  let hidden = false;
  const endItem = () => {
    if (item !== null && plain(item) !== "" && quotes === 0 && !hidden) {
      found.at(-1)?.items.push(plain(item));
    }
    item = null;
  };
  const endSection = () => {
    if (folds > 0 && !hidden) {
      text = before.text;
      found.at(-1)?.items.splice(before.items);
      hidden = true;
    }
    found.at(-1)?.words.push(...wordsOf(text));
    text = "";
  };
  for (const part of html.split(/(<[^>]*>)/)) {
    const tag = /^<(\/?)([a-z][a-z\d]*)/i.exec(part);
    if (tag === null) {
      if (heading !== null) heading += part;
      else if (!hidden) text += part;
      if (item !== null) item += part;
      continue;
    }
    const opens = tag[1] === "";
    const name = (tag[2] ?? "").toLowerCase();
    if (name === "details") {
      if (opens && folds === 0) {
        before = { text, items: found.at(-1)?.items.length ?? 0 };
      }
      folds = Math.max(0, folds + (opens ? 1 : -1));
      if (folds === 0) hidden = false;
    } else if (name === "blockquote") {
      endItem();
      quotes += opens ? 1 : -1;
    } else if (name === "ul" || name === "ol") {
      endItem();
      lists += opens ? 1 : -1;
    } else if (name === "li") {
      endItem();
      if (opens) item = "";
    } else if (/^h[1-3]$/.test(name) && lists === 0 && quotes === 0) {
      if (opens) {
        endSection();
        heading = "";
      } else if (heading !== null) {
        const title = `${"#".repeat(Number(name[1]))} ${plain(heading)}`;
        if (!hidden) found.push({ heading: title, items: [], words: [] });
        heading = null;
      }
    }
  }
  endSection();
  return found.slice(1);
}

/** How a program line of a proposal or of a draft's coverage starts. */
const PROGRAM =
  /^(?:[DHQU]\d+\b|(?:Option|Effect|Cost|Lacks) [A-Z]\b|(?:Against|Choice|Exit|Recommended):)/;

/**
 * The first thing the page shows otherwise than the reader gives it, or null: the headings and
 * the program lines are the same, every word of the text the reader gives is on the page, and
 * the page shows no word that is missing in a text the reader gives as a whole.
 */
export function firstDifference(
  read: readonly Given[],
  markdown: string,
): string | null {
  const shown = shownPage(markdown);
  for (let at = 0; at < Math.max(read.length, shown.length); at += 1) {
    const [given, seen] = [read[at], shown[at]];
    if (given === undefined || given.heading !== seen?.heading) {
      return `the reader gives ${given?.heading ?? "no more"}, the page ${seen?.heading ?? "no more"}`;
    }
    const lines = seen.items.filter((item) => PROGRAM.test(item));
    for (let n = 0; n < Math.max(given.items.length, lines.length); n += 1) {
      if (given.items[n] !== lines[n]) {
        return `under ${given.heading} the reader gives ${given.items[n] ?? "no line"}, the page ${lines[n] ?? "no line"}`;
      }
    }
    const words = new Set(seen.words);
    const hidden = given.words.find((word) => !words.has(word));
    if (hidden !== undefined) {
      return `under ${given.heading} the page does not show ${hidden}`;
    }
    const known = new Set(given.words);
    const lost = seen.words.find((word) => !known.has(word));
    if (given.whole === true && lost !== undefined) {
      return `under ${given.heading} the reader does not give ${lost}`;
    }
  }
  return null;
}

/** A small generator of numbers from 0 to 1 that gives the same ones for the same seed. */
function numbersFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** The text with a `W` at the start of each line under the headings `under` fits. */
export function numbered(text: string, under: RegExp): string {
  let inside = false;
  const lines = text.split("\n").map((line) => {
    if (line.startsWith("#")) inside = under.test(line);
    else if (inside) return line.replace(/^(- )?(?=.)/, "$&W ");
    return line;
  });
  return lines.join("\n");
}

/** `W` stands for a word of its own in each text. */
const HARMLESS = [
  "W",
  "W",
  "",
  "",
  "- W",
  "- W",
  "1. W",
  "2. W",
  "1) W",
  "> W",
  "   W",
  "  - W",
  "    W",
  "    - W",
  "---",
  "***",
  "#### W",
  "`W` W",
  "`<!-- W -->` W",
  "```\nW\n```",
  "~~~ sh\nW\n~~~",
  "````\n```\nW\n````",
  "| W |\n| --- |",
  "| W |\n| --- |\n| W |",
  "> W\n>\n> W",
  "_W_ W",
  "W < W > W",
];
const RISKY = [
  "W <W> W",
  "| W |\n| --- |\n| W | W |",
  "| `W | W` |",
  "<br>",
  "W\n2. W\n---",
  "W\n*\n---",
  "```",
  "~~~",
  "````",
  "  ```",
  "    ```",
  "- ```",
  "===",
  "  ---",
  "-",
  "*",
  "1.",
  "- <!--",
  "> <!--",
  "  <!--",
  "<!--",
  "-->",
  "<!-- W -->",
  "W <!-- W --> W",
  "W <!-- W",
  "- W <!-- W",
  "    W <!-- W -->",
  "`W",
  "W` <!-- `W",
  "<?php",
  "?>",
  "<![CDATA[",
  "]]>",
  "<!X",
  "<details>",
  "W <details>",
  "</details>",
  "<div>",
  "</div>",
  "<span>",
  "<style>",
  "</style>",
  "<pre>",
  "</pre>",
  "</b>",
];
/** Raw HTML that opens and closes, as it may stand around other lines. */
const AROUND = [
  ["<!--", "-->"],
  ["- <!--", "-->"],
  ["<details>", "</details>"],
  ["<div>", "</div>"],
  ["<pre>", "</pre>"],
  ["<style>", "</style>"],
  ["<?", "?>"],
  ["<![CDATA[", "]]>"],
  ["<span>", "</span>"],
  ["", ""],
] as const;
const FENCES = ["```", "~~~", "```\n```", "- ```", "  ```", ""];

const TAILS = [
  " <!-- W -->",
  " <!-- W",
  " <details>",
  " <? W ?>",
  " `<!-- W -->`",
  " `W",
  " _W_",
];

/** Texts made of the lines above, the same ones for the same seed. */
export class MadeUp {
  readonly #next: () => number;
  #words = 0;

  constructor(seed: number) {
    this.#next = numbersFrom(seed);
  }

  chance(share: number): boolean {
    return this.#next() < share;
  }

  one<T>(from: readonly T[]): T {
    return from[Math.floor(this.#next() * from.length)] as T;
  }

  word(text: string): string {
    return text.replace(
      /(?<![A-Za-z])W(?![A-Za-z])/g,
      () => `w${++this.#words}`,
    );
  }

  /**
   * One to eight lines, or `section` between two equal blocks: what a reader takes for the
   * closing line of the first block may open the second one, with the section lost between.
   */
  lines(section: string): string {
    if (this.chance(0.15)) {
      const [open, close] = this.one(AROUND);
      const block = `${open}\n${this.one(FENCES)}\n${close}`;
      return this.word(`${block}\n\n${section}\n\n${block}\n`);
    }
    const risk = this.chance(0.5) ? 0.4 : 0;
    const count = 1 + Math.floor(this.#next() * 8);
    const lines = Array.from({ length: count }, () =>
      this.one(this.chance(risk) ? RISKY : HARMLESS),
    );
    if (this.chance(0.05)) {
      lines.splice(Math.floor(this.#next() * count), 0, section);
    }
    return this.word(`${lines.join("\n")}\n`);
  }

  /** The text with something at the end of one of its lines that are not blank. */
  withTail(text: string): string {
    const lines = text.split("\n");
    const at = this.one([...lines.keys()].filter((n) => lines[n] !== ""));
    lines[at] += this.word(this.one(TAILS));
    return lines.join("\n");
  }
}
