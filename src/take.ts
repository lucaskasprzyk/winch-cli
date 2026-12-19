// The take: the first station of `winch run`, an action of winch without a model. It decides
// whether anything is made for an item: an item nobody accepted (no `ready`) is refused before
// it, and an item whose description lacks a required field stops for a person without a
// branch, a folder or a commit. Otherwise it writes `requirements.md` once, commits and pushes
// it with the record. docs/architecture.md, "The take", has the rules and their reasons.

import { type FoundMark, readMark } from "./close.ts";
import type { Field } from "./content/model.ts";
import {
  criteriaOf,
  type DescriptionField,
  descriptionFields,
  fieldKey,
  isEmptyField,
  linesOf,
  linksOf,
} from "./fields.ts";
import { writeOwnFile } from "./files.ts";
import { fileAt } from "./git.ts";
import { repositoryPathProblem, type Setup } from "./setup.ts";
import {
  commitItem,
  enterItem,
  type ItemSession,
  pushItem,
  REQUIREMENTS_FILE,
  type StepIo,
  takeOnOrigin,
} from "./step.ts";
import { tellPerson } from "./stop.ts";
import type {
  EventContent,
  Item,
  SignalMap,
  SignalMapping,
} from "./tracker/contract.ts";

/** How the take ended: the item is taken, or a person was told what is missing. */
export type TakeResult = "taken" | "stopped";

/**
 * Why the take refuses the item, or null when it carries `ready`: nobody said it may be worked
 * on. Asked at the take only: the take fixes what the steps are held to, and what the item was
 * accepted as is fixed with it. Validation keeps `ready` a label wherever `run` or `needs-human`
 * is a status, which would replace it (src/setup.ts).
 */
export function readyRefusal(item: Item, signals: SignalMap): string | null {
  if (item.signals.includes("ready")) return null;
  return `item ${item.ref} does not carry the ready signal (${shownMapping(signals.ready)}): nobody accepted it, so winch starts nothing on it; whoever accepts it sets the signal`;
}

function shownMapping(mapping: SignalMapping): string {
  return "label" in mapping
    ? `the label ${mapping.label}`
    : `the status ${mapping.status}`;
}

/** A field the setup requires that the description does not hold as the take needs it. */
export interface FieldProblem {
  /** The name as the setup writes it. */
  name: string;
  /** For a person: what is wrong with it. */
  why: string;
}

/**
 * The fields the take requires, in the setup's order: `tracker.required-fields`, then the
 * criteria field when the list does not name it, because the criteria are what every later
 * step is held to.
 */
export function requiredFields(tracker: Setup["tracker"]): string[] {
  const names = [...tracker.requiredFields];
  const key = fieldKey(tracker.criteriaField);
  if (!names.some((name) => fieldKey(name) === key)) {
    names.push(tracker.criteriaField);
  }
  return names;
}

/**
 * What the description lacks. A field is there when a part of the description has its name
 * (`fieldKey`) and text that is not empty (`isEmptyField`). The criteria field must be there
 * once, and hold at least one criterion: two parts with its name would leave open which one
 * the criteria are.
 */
export function fieldProblems(
  description: string,
  tracker: Setup["tracker"],
): FieldProblem[] {
  const fields = descriptionFields(description);
  const criteriaKey = fieldKey(tracker.criteriaField);
  const problems: FieldProblem[] = [];
  for (const name of requiredFields(tracker)) {
    const key = fieldKey(name);
    const parts = fields.filter((field) => fieldKey(field.name) === key);
    const heading = `"### ${name}"`;
    if (parts.length === 0) {
      problems.push({
        name,
        why: `the description has no part under a heading ${heading}`,
      });
    } else if (key === criteriaKey && parts.length > 1) {
      problems.push({
        name,
        why: `the description has ${parts.length} parts under a heading ${heading}, and the criteria are read from one`,
      });
    } else if (
      key === criteriaKey &&
      criteriaOf(parts[0]?.text ?? "").length === 0
    ) {
      problems.push({
        name,
        why: `the part under ${heading} holds no criterion`,
      });
    } else if (parts.every((part) => isEmptyField(part.text))) {
      problems.push({ name, why: `the part under ${heading} is empty` });
    }
  }
  return problems;
}

/** The criteria field of a description that `fieldProblems` found nothing wrong with. */
function criteriaField(
  description: string,
  tracker: Setup["tracker"],
): DescriptionField {
  const key = fieldKey(tracker.criteriaField);
  const field = descriptionFields(description).find(
    (candidate) => fieldKey(candidate.name) === key,
  );
  if (field === undefined) throw new Error("the criteria field is missing");
  return field;
}

/** One line of winch's text: every line ending and run of white space as one space. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * `requirements.md` as the take writes it: the header (title, reference, description
 * revision), winch's `## Criteria` and `## Resources`, and last `## Description` with the
 * description quoted line by line (`> `), so that no line of it is a heading, a list item or a
 * fence of this file and only winch's two sections are read (`parseRequirements`).
 */
export function requirementsText(
  item: Item,
  criteria: readonly string[],
  links: readonly string[],
  date: string,
): string {
  const description = item.description.trim();
  const quoted =
    description === ""
      ? ["(The item has no description.)"]
      : linesOf(description).map((line) => (line === "" ? ">" : `> ${line}`));
  return [
    `# ${oneLine(item.title)}`,
    "",
    `- Item: ${oneLine(item.ref)}`,
    `- Description revision: ${oneLine(item.descriptionRevision)}`,
    "",
    "## Criteria",
    "",
    ...criteria.map((criterion, i) => `- C${i + 1}: ${oneLine(criterion)}`),
    "",
    "## Resources",
    "",
    ...(links.length === 0
      ? ["None: the description holds no link."]
      : links.map((link, i) => `- R${i + 1}: ${oneLine(link)} (read ${date})`)),
    "",
    "## Description",
    "",
    ...quoted,
    "",
  ].join("\n");
}

/** The day of the take, in UTC, as the resources carry it. */
export function takeDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Takes the item of a session that is not taken. An item that does not carry `ready` is refused
 * first: the error says so, and nothing is written anywhere. One a merge closed earlier stops for
 * a person (`refuseClosed`). A missing field stops for a person: the
 * `question` event that names each field and why, `needs-human`, and nothing made for the item,
 * and `ready` removed last, as for a description edited in the second `ready` was set or later
 * (or a tracker that gives no time for `ready`); both have `ready` set again once put right.
 * Otherwise it enters the item branch, writes `requirements.md`, commits it with the record
 * (with `stopped` cleared) and pushes, and clears `needs-human` when the item carries it.
 * Throws when entering, writing, committing or pushing fails; the message says what the branch
 * and the working tree hold then.
 */
export async function takeItem(
  session: ItemSession,
  io: StepIo,
  prefix: string,
): Promise<TakeResult> {
  const { item, loaded } = session;
  const tracker = loaded.setup.tracker;
  const unready = readyRefusal(item, tracker.signals);
  if (unready !== null) throw new Error(unready);
  const closed = await refuseClosed(session, io, prefix);
  if (closed !== null) {
    io.stderr(`${prefix}: ${closed}\n`);
    return "stopped";
  }
  const problems = fieldProblems(item.description, tracker);
  if (problems.length > 0) {
    io.stderr(
      `${prefix}: item ${item.ref} is not taken: ${problems.map((p) => `${p.name}: ${p.why}`).join("; ")}\n`,
    );
    await tellPerson(
      session.tracker,
      item.ref,
      missingFieldsEvent(item, problems),
      io,
      prefix,
    );
    await removeReady(session, io, prefix);
    return "stopped";
  }
  const stale = await staleAcceptance(session);
  if (stale !== null) {
    io.stderr(`${prefix}: item ${item.ref} is not taken: ${stale}\n`);
    await tellPerson(
      session.tracker,
      item.ref,
      staleAcceptanceEvent(item, stale),
      io,
      prefix,
    );
    await removeReady(session, io, prefix);
    return "stopped";
  }

  const criteria = criteriaOf(criteriaField(item.description, tracker).text);
  const links = linksOf(item.description, (path) => {
    if (repositoryPathProblem(path) !== null) return false;
    const entry = fileAt(session.repoDir, loaded.commit, path, session.env);
    // A regular file or a directory; a link or a submodule is not what the item points at.
    return (
      entry.kind === "file" ||
      (entry.kind === "other" && entry.what === `${path} is a directory`)
    );
  });
  const text = requirementsText(item, criteria, links, takeDate(session.now()));

  enterItem(session, io);
  const path = `${session.itemDir}/${REQUIREMENTS_FILE}`;
  writeOwnFile(session.repoDir, path, text);
  session.record.stopped = null;
  commitItem(
    session,
    [{ path, content: text }],
    `Take item ${item.ref}`,
    io,
    prefix,
  );
  pushTake(session, ", and the working tree is on it");
  io.stdout(
    `Take: item ${item.ref}, ${count(criteria.length, "criterion", "criteria")} and ${count(links.length, "resource", "resources")} in ${path}, committed and pushed at ${session.tip}\n`,
  );
  await clearAfterTake(session, io, prefix);
  return "taken";
}

/** The second a time falls in, as trackers give times: whole seconds. */
function secondOf(time: string): number {
  return Math.floor(Date.parse(time) / 1000);
}

/**
 * Why what `ready` accepted is not what the description reads now, or null when it is: the
 * description was edited in the second `ready` was set or later (an edit in the same second
 * cannot be ordered and counts as after), or the tracker gives no time for `ready`. A description
 * never edited, or edited before `ready`, is the one that was accepted. Throws the tracker's
 * error when a time cannot be read: nothing is refused and nothing is made then.
 */
async function staleAcceptance(session: ItemSession): Promise<string | null> {
  const { item, tracker } = session;
  const readyAt = await tracker.signalSetAt(item.ref, "ready");
  const editedAt = await tracker.descriptionEditedAt(item.ref);
  if (readyAt === null) {
    return "the tracker gives no time for the ready signal, so winch cannot tell whether the description is the one that was accepted";
  }
  if (editedAt === null || secondOf(editedAt) < secondOf(readyAt)) return null;
  return `the description was edited at ${editedAt}, in the second the ready signal was set (${readyAt}) or later, so it is not the one that was accepted`;
}

/**
 * Removes `ready` after a refusal that needs it set again, last, after the event and
 * `needs-human`. A failure is said on stderr: the refusal and `needs-human` stay, and nothing is
 * made for the item either way.
 */
async function removeReady(
  session: ItemSession,
  io: StepIo,
  prefix: string,
): Promise<void> {
  const { item } = session;
  try {
    await session.tracker.clearSignal(item.ref, "ready");
    item.signals = item.signals.filter((signal) => signal !== "ready");
  } catch (error) {
    io.stderr(
      `${prefix}: ready was not removed on item ${item.ref}: ${(error as Error).message}; whoever sets it again has to remove it first\n`,
    );
  }
}

/** The event goes out before `removeReady()`, so it cannot say that the removal worked. */
const STILL_READY =
  "If the signal is still set, winch could not remove it: remove it first, then set it, because only setting it anew accepts the item.";

/** The `question` event of a take that refused a description edited after `ready`. */
function staleAcceptanceEvent(item: Item, why: string): EventContent {
  return {
    kind: "question",
    title: item.title,
    fields: [{ name: "Stopped at", value: "take" }],
    sections: [
      { heading: "What is wrong", lines: [`${capital(why)}.`] },
      {
        heading: "What was done",
        lines: [
          "Nothing was made for the item: no branch, no folder, no commit. winch removes the ready signal after this comment.",
        ],
      },
      {
        heading: "Who it goes to",
        lines: ["Whoever accepts the item."],
      },
      {
        heading: "How to resume",
        lines: [
          `Read the description as it is now. If it is right, set the ready signal again: the ready signal has to be set again for the description as it reads now. ${STILL_READY} Then start winch on item ${item.ref} again, as it was started before: it takes the item and clears needs-human then.`,
        ],
      },
    ],
  };
}

function capital(text: string): string {
  return text.slice(0, 1).toUpperCase() + text.slice(1);
}

/**
 * Asks a person what to do with an item `winch close` marked as closed by a merge and that is
 * open again: the requirements, the plan and the pull request winch finds for it are the merged
 * ones (#70). Returns why the item is refused, or null when origin holds no mark for it.
 */
async function refuseClosed(
  session: ItemSession,
  io: StepIo,
  prefix: string,
): Promise<string | null> {
  const { item, repoDir, env } = session;
  const found = readMark(repoDir, item.ref, env);
  if (found === null) return null;
  await tellPerson(
    session.tracker,
    item.ref,
    closedByMergeEvent(session, found),
    io,
    prefix,
  );
  return `item ${item.ref} is not taken: ${closedBy(found)}, and it is open again; winch asks on the item what is to be done, and goes on with nothing of the earlier run`;
}

function closedBy({ ref, mark }: FoundMark): string {
  return mark === null
    ? `origin holds ${ref}, the mark of an item a merge closed, and winch cannot read what it says`
    : `the merge of ${mark.pullRequest.url} closed it (${ref} on origin)`;
}

/**
 * For a start that finds the item taken: one a merge closed earlier is refused (`refuseClosed`),
 * before anything is pushed. When origin does not hold the take (its push failed),
 * pushes the branch before the working tree moves onto it and then clears `needs-human` as the
 * take does, so a take that could not be pushed is completed by the next start of either
 * command. Throws when the push fails again.
 */
export async function sendTake(
  session: ItemSession,
  io: StepIo,
  prefix: string,
): Promise<void> {
  const closed = await refuseClosed(session, io, prefix);
  if (closed !== null) throw new Error(closed);
  if (takeOnOrigin(session)) return;
  pushTake(session, "");
  io.stdout(
    `Take: item ${session.item.ref}, taken in this clone only until now, pushed at ${session.tip}\n`,
  );
  await clearAfterTake(session, io, prefix);
}

function pushTake(session: ItemSession, tree: string): void {
  try {
    pushItem(session);
  } catch (error) {
    throw new Error(
      `the take of item ${session.item.ref} is committed on ${session.branch.branch} at ${session.tip} in this clone only${tree}: ${(error as Error).message}. The next start in this clone pushes it before any step or station`,
    );
  }
}

/**
 * Clears `needs-human` after the take reached origin, never before, so the signal stays on
 * until the branch holds the take. A failure is said on stderr and changes nothing else.
 */
async function clearAfterTake(
  session: ItemSession,
  io: StepIo,
  prefix: string,
): Promise<void> {
  const { item } = session;
  if (!item.signals.includes("needs-human")) return;
  try {
    await session.tracker.clearSignal(item.ref, "needs-human");
    item.signals = item.signals.filter((signal) => signal !== "needs-human");
  } catch (error) {
    io.stderr(
      `${prefix}: needs-human was not cleared on item ${item.ref}: ${(error as Error).message}\n`,
    );
  }
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The `question` event of a start on an item that a merge closed and somebody opened again. */
function closedByMergeEvent(
  session: ItemSession,
  found: FoundMark,
): EventContent {
  const { item, branch, itemDir } = session;
  return {
    kind: "question",
    title: item.title,
    fields: [
      { name: "Stopped at", value: "take" },
      { name: "Mark", value: `${found.ref} on origin` },
      ...(found.mark === null
        ? []
        : [
            { name: "Merged as", value: found.mark.pullRequest.url },
            { name: "Merge commit", value: found.mark.mergeCommit },
          ]),
    ],
    sections: [
      {
        heading: "The question",
        lines: [
          "A merge closed this item, and it is open again. Is it new work, or is this item to be done anew? winch does not go on with the requirements and the plan of the earlier run.",
        ],
      },
      {
        heading: "What was done",
        lines: ["Nothing: no branch, no commit and no push."],
      },
      {
        heading: "How to resume",
        lines: [
          "For new work, open a new item and close this one.",
          `To do this item anew, delete the branch ${branch.branch} on origin and in every clone, remove the folder ${itemDir} from the default branch, then delete the mark with the command below, and start winch on item ${item.ref} again. With the mark gone and the branch or the folder left, winch would go on with what they hold.`,
          `git push origin --delete ${found.ref}`,
        ],
      },
    ],
  };
}

/** The `question` event of a take that a missing field stopped. */
export function missingFieldsEvent(
  item: Item,
  problems: readonly FieldProblem[],
): EventContent {
  const fields: Field[] = [
    { name: "Stopped at", value: "take" },
    { name: "Missing", value: problems.map((p) => p.name).join(", ") },
  ];
  return {
    kind: "question",
    title: item.title,
    fields,
    sections: [
      {
        heading: "What is missing",
        lines: problems.map((p) => `${p.name}: ${p.why}.`),
      },
      {
        heading: "What was done",
        lines: [
          "Nothing was made for the item: no branch, no folder, no commit. winch removes the ready signal after this comment: it has to be set again once the field is added.",
        ],
      },
      {
        heading: "Who it goes to",
        lines: ["Whoever can complete the item's description."],
      },
      {
        heading: "How to resume",
        lines: [
          'Add each field to the description under its heading, as the issue form writes it: a line "### <name>", then its text. Names are compared without letter case.',
          `Then set the ready signal again. ${STILL_READY} After that, start winch on item ${item.ref} again, as it was started before: it takes the item once every field is there and the ready signal is set, and clears needs-human then.`,
        ],
      },
    ],
  };
}
