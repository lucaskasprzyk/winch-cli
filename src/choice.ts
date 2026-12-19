// The choice: what a person takes of a proposal, and the words they said with it (#111). winch
// checks the letter against the proposal and keeps the words as they came. It does not read
// decisions out of them: the step `item` does, and has to quote them (src/item-draft.ts). This
// module opens no file.

import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { type BlockFields, readBlock, stampBlock } from "./block.ts";
import {
  EXITS,
  type Exit,
  LETTERS,
  type Letter,
  type Proposal,
  readProposal,
} from "./proposal.ts";

const MODES = ["recommendation", "choice"] as const;
const MADE = ["step", "by-hand"] as const;

export interface Choice {
  /** The file name of the proposal. */
  proposal: string;
  proposalSha256: string;
  /** `P<n>`, as the proposal writes it. */
  part: string;
  option: Letter;
  recommended: Letter;
  /** `recommendation`: the person took the proposal as it is. */
  mode: (typeof MODES)[number];
  exit: Exit;
  /** Who chose. */
  by: string;
  /** As `toISOString()` writes it. */
  at: string;
  /** `by-hand`: no step left the proposal, so it has no metrics. */
  made: (typeof MADE)[number];
  /** Byte for byte as they were said; empty when nothing was. */
  words: Buffer;
}

export interface ChoiceInput {
  /** The latest proposal of the topic. */
  latest: { file: string; content: Buffer };
  /** The file name of the proposal the person read. */
  seen: string;
  /** Null when the person named none. */
  part: string | null;
  letter: string;
  words: Buffer;
  by: string;
  at: Date;
}

/** A refusal; the message is the reason alone. */
export class ChoiceError extends Error {
  override name = "ChoiceError";
}

/** The fields in their order: the key, what its value has to be, and whether a value is that. */
const FIELDS: readonly (readonly [
  string,
  string,
  (value: string) => boolean,
])[] = [
  [
    "proposal",
    "a file name as a JSON string",
    (value) => isFileName(jsonString(value) ?? ""),
  ],
  [
    "proposal-sha256",
    "64 lower-case hex digits",
    (value) => /^[0-9a-f]{64}$/.test(value),
  ],
  ["part", "P<n>", (value) => /^P[1-9]\d*$/.test(value)],
  ["option", "A, B or C", oneOf(LETTERS)],
  ["recommended", "A, B or C", oneOf(LETTERS)],
  ["mode", "recommendation or choice", oneOf(MODES)],
  ["exit", "one-item, spec, brainstorm, drop or postpone", oneOf(EXITS)],
  [
    "by",
    "a name as a JSON string",
    (value) => (jsonString(value) ?? "").trim() !== "",
  ],
  ["at", "a moment in ISO 8601, UTC", isMoment],
  ["made", "step or by-hand", oneOf(MADE)],
];

const OPENING = "---\n";
const CLOSING = "\n---\n";

/** Checks a choice and builds its file, `content`. */
export function makeChoice(input: ChoiceInput): {
  choice: Choice;
  content: Buffer;
} {
  const { latest, seen, words, by } = input;
  if (!isFileName(latest.file)) {
    throw new Error(`"${latest.file}" is not a file name`);
  }
  const proposal = proposalOf(latest.file, latest.content);
  if (seen !== latest.file) {
    throw new ChoiceError(
      `you saw ${seen}, but ${latest.file} is newer: read it and choose again`,
    );
  }
  const [first, ...others] = proposal.parts;
  if (input.part === null && others.length > 0) {
    throw new ChoiceError(
      `the proposal has the parts ${idsOf(proposal)}: say which one`,
    );
  }
  const part = input.part ?? first?.id ?? "";
  const taken = takenFrom(proposal, part, input.letter);
  if (by.trim() === "") {
    throw new ChoiceError("the choice names nobody: say who chose");
  }
  refuseBlank(words);
  const choice: Choice = {
    proposal: latest.file,
    proposalSha256: sha256(latest.content),
    part,
    ...taken,
    mode: modeOf(taken.option, taken.recommended, words),
    by,
    at: input.at.toISOString(),
    made: madeOf(latest.content),
    words,
  };
  const block = Buffer.from(stampBlock("", blockFields(choice)));
  return { choice, content: Buffer.concat([block, words]) };
}

/**
 * Reads the file of a choice and checks it against the proposal it names. `proposalBytes` gives
 * the bytes of that proposal, and throws its own reason when the topic does not have it.
 */
export function readChoice(
  content: Buffer,
  proposalBytes: (file: string) => Buffer,
): Choice {
  const { lines, words } = cut(content);
  const choice = { ...readFields(lines), words };
  refuseBlank(words);
  const mode = modeOf(choice.option, choice.recommended, words);
  if (mode !== choice.mode) {
    throw new ChoiceError(
      mode === "choice"
        ? "the choice says mode recommendation, but holds words or another option"
        : "mode of the choice is not recommendation, as the recommended option without words is: choice",
    );
  }
  const file = choice.proposal;
  const bytes = proposalBytes(file);
  if (sha256(bytes) !== choice.proposalSha256) {
    throw new ChoiceError(`the proposal ${file} changed after the choice`);
  }
  // Nobody but a person's hand makes these differ, and a step would start on an exit that the
  // proposal does not give.
  const { recommended, exit } = takenFrom(
    proposalOf(file, bytes),
    choice.part,
    choice.option,
  );
  const given = { recommended, exit, made: madeOf(bytes) };
  for (const key of ["recommended", "exit", "made"] as const) {
    if (choice[key] !== given[key]) {
      throw new ChoiceError(
        `${key} of the choice is not ${given[key]}, as the proposal has it: ${choice[key]}`,
      );
    }
  }
  return choice;
}

/**
 * The lines of winch's block and the bytes after it. No value holds a line break, so the first
 * closing line is winch's, whatever the words start with. `readBlock()` passes over what it
 * cannot read and does not say where the words start.
 */
function cut(content: Buffer): { lines: string[]; words: Buffer } {
  // The search starts at the line break of the opening, so that a block may be empty.
  const at = content.indexOf(CLOSING, OPENING.length - 1);
  const block = content.subarray(0, at + CLOSING.length);
  if (
    at === -1 ||
    !content.subarray(0, OPENING.length).equals(Buffer.from(OPENING)) ||
    !isUtf8(block)
  ) {
    throw new ChoiceError("the choice does not start with winch's block");
  }
  return {
    lines: block.toString("utf8").split("\n").slice(1, -2),
    words: content.subarray(block.length),
  };
}

function readFields(lines: readonly string[]): Omit<Choice, "words"> {
  const values = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(": ");
    const key = colon === -1 ? line : line.slice(0, colon);
    if (colon === -1 || FIELDS.every(([known]) => known !== key)) {
      throw new ChoiceError(`unknown field "${key}" in the choice`);
    }
    if (values.has(key)) {
      throw new ChoiceError(`the choice gives ${key} twice`);
    }
    values.set(key, line.slice(colon + 2));
  }
  for (const [key] of FIELDS) {
    if (!values.has(key)) throw new ChoiceError(`the choice has no ${key}`);
  }
  for (const [index, key] of [...values.keys()].entries()) {
    if (key !== FIELDS[index]?.[0]) {
      throw new ChoiceError(`${key} is out of order in the choice`);
    }
  }
  const value = (key: string): string => values.get(key) ?? "";
  for (const [key, what, fits] of FIELDS) {
    if (!fits(value(key))) {
      throw new ChoiceError(
        `${key} of the choice is not ${what}: ${value(key)}`,
      );
    }
  }
  return {
    proposal: jsonString(value("proposal")) ?? "",
    proposalSha256: value("proposal-sha256"),
    part: value("part"),
    option: value("option") as Letter,
    recommended: value("recommended") as Letter,
    mode: value("mode") as Choice["mode"],
    exit: value("exit") as Exit,
    by: jsonString(value("by")) ?? "",
    at: value("at"),
    made: value("made") as Choice["made"],
  };
}

function blockFields(choice: Choice): BlockFields {
  return [
    ["proposal", JSON.stringify(choice.proposal)],
    ["proposal-sha256", choice.proposalSha256],
    ["part", choice.part],
    ["option", choice.option],
    ["recommended", choice.recommended],
    ["mode", choice.mode],
    ["exit", choice.exit],
    ["by", JSON.stringify(choice.by)],
    ["at", choice.at],
    ["made", choice.made],
  ];
}

function proposalOf(file: string, content: Buffer): Proposal {
  const { proposal, problems } = readProposal(content);
  if (proposal === null) {
    throw new ChoiceError(
      [`the proposal ${file} cannot be read:`, ...problems].join("\n"),
    );
  }
  return proposal;
}

/** What the proposal gives for an option of a part. */
function takenFrom(
  proposal: Proposal,
  id: string,
  letter: string,
): Pick<Choice, "option" | "recommended" | "exit"> {
  const part = proposal.parts.find((one) => one.id === id);
  if (part === undefined) {
    throw new ChoiceError(
      `the proposal has no part ${id}; it has ${idsOf(proposal)}`,
    );
  }
  const option = part.options.find((one) => one.letter === letter);
  if (option === undefined) {
    const letters = part.options.map((one) => one.letter).join(", ");
    throw new ChoiceError(`${id} has no option ${letter}; it has ${letters}`);
  }
  const { letter: recommended, exit } = part.recommendation;
  return { option: option.letter, recommended, exit };
}

function idsOf(proposal: Proposal): string {
  return proposal.parts.map(({ id }) => id).join(", ");
}

/** Blank words would make a `choice` of a person who said nothing, and dropping them is a change. */
function refuseBlank(words: Buffer): void {
  if (words.length > 0 && words.every(isAsciiBlank)) {
    throw new ChoiceError(
      "the words of the choice are blank: give words, or none at all",
    );
  }
}

function isAsciiBlank(byte: number): boolean {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
}

function modeOf(
  option: Letter,
  recommended: Letter,
  words: Buffer,
): Choice["mode"] {
  return option === recommended && words.length === 0
    ? "recommendation"
    : "choice";
}

/** Whether a step left the proposal: winch writes the attempt's id into the block of its file. */
function madeOf(proposal: Buffer): Choice["made"] {
  const attempt = readBlock(proposal.toString("utf8"))?.get("attempt") ?? "";
  return attempt.trim() === "" ? "by-hand" : "step";
}

function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function isFileName(text: string): boolean {
  return /^[^/\\]+$/.test(text) && text !== "." && text !== "..";
}

function oneOf(known: readonly string[]): (value: string) => boolean {
  return (value) => known.includes(value);
}

/** The string `text` stands for, or null when `JSON.stringify()` does not write it that way. */
function jsonString(text: string): string | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "string" && JSON.stringify(value) === text
      ? value
      : null;
  } catch {
    return null;
  }
}

/** Whether `text` is a moment that exists, written as `toISOString()` writes it. */
function isMoment(text: string): boolean {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text;
}
