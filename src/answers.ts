// Answers of a person to a question that stopped a run (#65): the command `/winch answer` in a
// comment on the item, and `answers.md` in the item folder, where winch keeps each answer it took.
// A comment is text from outside: it is quoted line by line, so nothing in it can be a field, a
// heading or an answer of its own. docs/architecture.md, "An answer from the item".

import { createHash } from "node:crypto";
import { linesOf } from "./fields.ts";
import type { EventContent, Item, ItemComment } from "./tracker/contract.ts";

/** winch's file of answers, relative to the item folder. */
export const ANSWERS_FILE = "answers.md";

const COMMAND = "/winch answer";
const PLACEHOLDER = "<your answer>";

/** The command as a question's comment shows it, to copy. */
export const COMMAND_TO_COPY = `${COMMAND} ${PLACEHOLDER}`;

/** How much of an answer its event comment quotes; `answers.md` holds the whole text. */
const QUOTED_CHARACTERS = 1000;

/** The committed file that holds an open question. */
export interface Question {
  /** Relative to the item folder: `plan.md` or `phases/<n>.md`. */
  file: string;
  /** The SHA-256 of the file as committed, hex: another text of the file is another question. */
  sha256: string;
  /** What it asks, as the file says it. */
  asked: string;
}

/** One answer winch took, as `answers.md` holds it. */
export interface Answer extends Question {
  /** The identifier of the comment, which keeps it from being taken a second time. */
  comment: string;
  author: string;
  /** When the comment was written, ISO 8601, as the tracker says. */
  at: string;
  text: string;
}

/** The comments with the command that a question does not take, by why. */
export interface Untaken {
  /** By someone `tracker.allowed` does not list. */
  unlisted: number;
  /** Without an answer's text right after the command. */
  empty: number;
  /** With a punctuation mark or another sign right after the command, as in `/winch answer: x`. */
  joined: number;
  /** With an answer, written before the question was committed. */
  older: number;
  /** With an answer the question does not take (a question that takes one text only). */
  other: number;
  /** With `keep`, held for the question about the changed description; not for this file's. */
  held: number;
}

/** Why a question does not take the answer of someone listed, written at `at`; null to take it. */
export type Refuses = (text: string, at: string) => "other" | "held" | null;

/**
 * What a changed description asks (#163): the one answer is `keep`, so the run goes on with the
 * requirements as taken. The question names only the SHA-256 of the text now, never a line of
 * it: that text may come from someone `tracker.allowed` does not list, and agents read
 * `answers.md`.
 */
export const DESCRIPTION_FILE = "description";

export function descriptionQuestion(description: string): Question {
  const sha256 = sha256Of(Buffer.from(description));
  return {
    file: DESCRIPTION_FILE,
    sha256,
    asked: `The description of the item changed after the take, to the text with SHA-256 ${sha256}. Go on with the requirements as taken?`,
  };
}

/** The one answer to that question: `keep`, in any letter case, white space around it aside. */
export function isKeep(text: string): boolean {
  return text.trim().toLowerCase() === "keep";
}

/** The question about a changed description takes `keep` alone. */
export const onlyKeep: Refuses = (text) => (isKeep(text) ? null : "other");

/**
 * While the description is changed and not kept, the question of a file takes no `keep` written
 * in the second of the last edit or later: whoever wrote it knew the changed text. One from
 * before that edit cannot have meant it, and answers the file.
 */
export function holdsKeep(editedAt: string): Refuses {
  return (text, at) =>
    isKeep(text) && notBefore(at, editedAt) ? "held" : null;
}

export function sha256Of(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Whether a time is in the second of `since` or later: trackers give times to the second. */
function notBefore(at: string, since: string): boolean {
  return Date.parse(at) >= Math.floor(Date.parse(since) / 1000) * 1000;
}

/**
 * Whether one of `answers` answers the file as it was last committed, at `since`. The bytes alone
 * do not say it: a plan written again can come back word for word, and then asks anew.
 */
export function answersQuestion(
  answers: readonly Answer[],
  file: string,
  content: Buffer,
  since: () => string,
): boolean {
  const sha256 = sha256Of(content);
  return answers.some(
    (answer) =>
      answer.file === file &&
      answer.sha256 === sha256 &&
      notBefore(answer.at, since()),
  );
}

/**
 * The answer a comment gives: the text after `/winch answer` and white space at its very start,
 * without the white space around it. `empty` when nothing stands there, on that line, or only the
 * placeholder; `joined` when a sign follows the command instead of white space; null for any other
 * comment, which answers nothing.
 */
export function answerIn(
  comment: string,
): { text: string } | "empty" | "joined" | null {
  if (!comment.startsWith(COMMAND)) return null;
  const rest = comment.slice(COMMAND.length);
  if (/^[\p{P}\p{S}]/u.test(rest)) return "joined";
  if (rest !== "" && !/^\s/.test(rest)) return null;
  const text = plainLines(rest);
  return text === PLACEHOLDER || !/^[^\S\r\n\u2028\u2029]+\S/.test(rest)
    ? "empty"
    : { text };
}

/**
 * What a question takes of the item's comments, oldest first: each answer of someone listed that
 * was written in the second of `since` or later and that `known` does not hold yet. `relative`
 * replaces the paths of the machine, as in every text winch commits. `refuses` comes before the
 * time: an answer the question never takes is not told to be written again. A command written
 * before the newest answer winch holds is not counted as untaken, because the item went on since;
 * a held `keep` is, because it is still to be taken.
 */
export function answersTo(
  question: Question,
  comments: readonly ItemComment[],
  since: string,
  known: readonly Answer[],
  relative: (text: string) => string,
  refuses: Refuses = () => null,
): { taken: Answer[]; untaken: Untaken } {
  const taken: Answer[] = [];
  const passed: { why: keyof Untaken; at: string }[] = [];
  for (const comment of comments) {
    const answer = answerIn(comment.text);
    if (answer === null) continue;
    if (known.some((entry) => entry.comment === comment.id)) continue;
    const { at } = comment;
    const before = !notBefore(at, since);
    if (!comment.listed || comment.actor === null) {
      if (!before) passed.push({ why: "unlisted", at });
    } else if (answer === "empty" || answer === "joined") {
      if (!before) passed.push({ why: answer, at });
    } else {
      const refused = refuses(answer.text, at) ?? (before ? "older" : null);
      if (refused !== null) {
        passed.push({ why: refused, at });
        continue;
      }
      taken.push({
        ...question,
        asked: plainLines(relative(question.asked)),
        comment: oneLine(comment.id),
        author: oneLine(comment.actor),
        at: oneLine(at),
        text: plainLines(relative(answer.text)),
      });
    }
  }
  const untaken: Untaken = {
    unlisted: 0,
    empty: 0,
    joined: 0,
    older: 0,
    other: 0,
    held: 0,
  };
  const held = [...known, ...taken];
  for (const { why, at } of passed) {
    if (why === "held" || held.every((entry) => notBefore(at, entry.at))) {
      untaken[why] += 1;
    }
  }
  return { taken, untaken };
}

/**
 * For a person: how many comments with the command the question in `file` did not take, and why;
 * no name, no text. `since` is the machine's time of a file's commit, and the tracker's time of
 * the last edit of the description.
 */
export function untakenLines(
  untaken: Untaken,
  since: string,
  file: string,
): string[] {
  const comments = (n: number) =>
    `${n} ${n === 1 ? "comment" : "comments"} with ${COMMAND}`;
  return [
    ...(untaken.unlisted === 0
      ? []
      : [
          `${comments(untaken.unlisted)} by someone tracker.allowed in .winch/setup.yaml on the default branch does not list.`,
        ]),
    ...(untaken.empty === 0
      ? []
      : [
          `${comments(untaken.empty)} without an answer right after the command, on the same line.`,
        ]),
    ...(untaken.joined === 0
      ? []
      : [
          `${comments(untaken.joined)} followed by a punctuation mark or another sign. Write it again with a space there, then the answer.`,
        ]),
    ...(untaken.older === 0
      ? []
      : [
          file === DESCRIPTION_FILE
            ? `${comments(untaken.older)} written before the last edit of the description, at ${since} by the tracker's clock. If it was meant for the description as it reads now, write it again.`
            : `${comments(untaken.older)} written before the question that stood then was committed, at ${since} by the clock of the machine that ran winch. If it was meant for this question, write it again.`,
        ]),
    ...(untaken.other === 0
      ? []
      : [
          `${comments(untaken.other)} with an answer this question does not take: this question takes only \`keep\`.`,
        ]),
    ...(untaken.held === 0
      ? []
      : [
          `${comments(untaken.held)} that says only \`keep\`, written since the last edit of the description: it is held for the question about the changed description, which comes after this one. An answer to this question has to be written in other words.`,
        ]),
  ];
}

const HEAD = [
  "# Answers",
  "",
  "Answers to the questions that stopped a run of this item, taken from comments on it. winch writes this",
  "file and refuses it when anything else changed it.",
  "",
];

/** `answers.md` with these answers, oldest first. */
export function answersText(answers: readonly Answer[]): string {
  return [
    ...HEAD,
    ...answers.flatMap((answer, i) => [
      `## Answer ${i + 1}`,
      "",
      `- Asked in: ${answer.file}`,
      `- SHA-256: ${answer.sha256}`,
      `- Comment: ${answer.comment}`,
      `- Author: ${answer.author}`,
      `- Written: ${answer.at}`,
      "",
      "Asked:",
      "",
      ...quoted(answer.asked),
      "",
      "Answered:",
      "",
      ...quoted(answer.text),
      "",
    ]),
  ].join("\n");
}

// `[^\n]`, not `.`: a person's text may hold a line separator (U+2028), at which `.` stops.
const ENTRY =
  /^## Answer \d+\n\n- Asked in: ([^\n]*)\n- SHA-256: ([^\n]*)\n- Comment: ([^\n]*)\n- Author: ([^\n]*)\n- Written: ([^\n]*)\n\nAsked:\n\n((?:>[^\n]*\n)+)\nAnswered:\n\n((?:>[^\n]*\n)+)$/;

/**
 * The answers of an `answers.md`, or null for a file winch would not write byte for byte: an
 * answer read wrongly could be taken twice, or count for a question nobody answered.
 */
export function readAnswers(content: Buffer): Answer[] | null {
  const answers: Answer[] = [];
  // Every line of a person's text starts with `>`, so only winch's own headings split the file.
  for (const part of content
    .toString("utf8")
    .split(/\n(?=## )/)
    .slice(1)) {
    const match = ENTRY.exec(part);
    if (match === null) return null;
    const [, file, sha256, comment, author, at, asked, text] =
      match as unknown as string[];
    answers.push({
      file: file as string,
      sha256: sha256 as string,
      comment: comment as string,
      author: author as string,
      at: at as string,
      asked: unquoted(asked as string),
      text: unquoted(text as string),
    });
  }
  return answers.length > 0 && Buffer.from(answersText(answers)).equals(content)
    ? answers
    : null;
}

/** The event `answer`: what winch took, and where the run goes with it. */
export function answerEvent(
  item: Item,
  path: string,
  answers: readonly Answer[],
  goesTo: string,
  recorded: string,
): EventContent {
  const description = answers[0]?.file === DESCRIPTION_FILE;
  return {
    kind: "answer",
    title: item.title,
    fields: [
      { name: "Question in", value: answers[0]?.file ?? "" },
      description
        ? { name: "The run goes on with", value: "the requirements as taken" }
        : { name: "The run goes back to", value: "plan" },
    ],
    sections: [
      ...answers.map((answer) => ({
        heading: `Answer of ${answer.author}, written ${answer.at}`,
        lines: [cut(answer.text, path)],
      })),
      { heading: "What happens now", lines: [goesTo, recorded] },
    ],
  };
}

function cut(text: string, path: string): string {
  const characters = [...text];
  return characters.length <= QUOTED_CHARACTERS
    ? text
    : `${characters.slice(0, QUOTED_CHARACTERS).join("")}… (cut here; ${path} holds the whole answer)`;
}

/** The text with `\n` for every line ending, without the white space around it. */
function plainLines(text: string): string {
  return linesOf(text).join("\n").trim();
}

/** A field of an entry stands on one line, whatever a tracker names its users. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function quoted(text: string): string[] {
  return text.split("\n").map((line) => (line === "" ? ">" : `> ${line}`));
}

function unquoted(block: string): string {
  return block
    .slice(0, -1)
    .split("\n")
    .map((line) => line.slice(2))
    .join("\n");
}
