// Tries the skill of a topic step against its fixtures with a real model, outside `npm run check`:
//
//   node scripts/topic-trial.ts <skill> --runs <n> --model <model> [--effort <effort>] [--keep]
//     [--plan <fixture>]
//
// It is to the steps of a topic what scripts/skill-trial.ts is to the steps of an item. A fixture
// is a folder under scripts/topic-trials/<skill>/ with the topic's files in `topic/`, the files of
// the default branch in `repo/`, and in `expected.json` what the result has to show. The agent gets
// copies of the first two in temporary directories and never a path or a name that leads to the
// third. The runner of these steps does not exist yet (#112), so the script gives the agent what
// that issue describes: a working directory, an input directory, an empty output directory, file
// tools only, the prompt and the variables. There is no second attempt: the first file is judged.
// `--plan` runs one fixture of `winch-item` alone and then has `winch-plan` plan its last item.
// Docs: docs/testing.md, "Topic skill trials".

import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { readBlock, withoutBlock } from "../src/block.ts";
import { startFailure } from "../src/check.ts";
import { markdownLines } from "../src/completeness.ts";
import {
  criteriaOf,
  descriptionFields,
  fieldKey,
  linksOf,
} from "../src/fields.ts";
import type { Env } from "../src/git.ts";
import {
  type InputSource,
  inputLines,
  LESSONS_PATH,
  TemporaryDirs,
  writeInputDir,
} from "../src/inputs.ts";
import {
  type DraftContext,
  type ItemDraft,
  readItemDraft,
  type StopKind,
} from "../src/item-draft.ts";
import { defaultLaunchers } from "../src/launch/adapters.ts";
import { type MachinePaths, machinePaths } from "../src/machine-paths.ts";
import { type Proposal, readProposal } from "../src/proposal.ts";
import {
  DEFAULT_VISION_PATH,
  type Profile,
  parseSetup,
  repositoryPathProblem,
  SETUP_PATH,
  type Setup,
} from "../src/setup.ts";
import {
  judge,
  REQUIREMENTS_FILE,
  readArtifact,
  skillCopy,
} from "../src/step.ts";
import { skillText } from "../src/steps.ts";
import { requirementsText, takeDate } from "../src/take.ts";
import {
  parseTrialArgs,
  runTrials,
  summary,
  type TrialContext,
  type TrialIo,
  type TrialOptions,
  type TrialResults,
} from "./skill-trial.ts";

export const USAGE =
  "usage: node scripts/topic-trial.ts <skill> --runs <n> --model <model> [--effort <effort>] [--keep] [--plan <fixture>]";

/** One topic step: the skill it uses is its key in `TOPIC_STEPS`. */
interface TopicStep {
  step: string;
  /** The file it leaves. */
  output: string;
  /** The keys of the setup beyond the trial's profile. */
  setupKeys: string;
  /** Reads what a fixture expects, and refuses a faulty one before any run. */
  read: (
    dir: string,
    repo: RepoFiles,
    tracker: Setup["tracker"],
  ) => FixtureOfStep;
}

interface FixtureOfStep {
  /** The part the agent is told, for a step that works on one. */
  part: string | null;
  /** Whether a run should leave an item, which `--plan` needs. */
  item: boolean;
  judge: (content: Buffer, told: Told, env: Env) => Judged;
}

/** The fields an item has to have here, and the one check its criteria can name. */
export const ITEM_SETUP_KEYS = [
  "tracker:",
  "  required-fields: [What, Done when, Spec / context reference, Out of scope]",
  "  criteria-field: Done when",
  "checks: [npm test]",
  "",
].join("\n");

const TOPIC_STEPS: ReadonlyMap<string, TopicStep> = new Map([
  [
    "winch-propose",
    {
      step: "propose",
      output: "proposal.md",
      setupKeys: "",
      read: (dir, repo) => {
        const expected = readExpectation(dir, repo);
        return {
          part: null,
          item: false,
          judge: (content) => judgeProposal(content, repo, expected),
        };
      },
    },
  ],
  [
    "winch-item",
    {
      step: "item",
      output: "item.md",
      setupKeys: ITEM_SETUP_KEYS,
      read: (dir, _repo, tracker) => {
        const chosen = readChosen(join(dir, "topic"));
        const expected = readItemExpectation(dir, chosen.choice.words, tracker);
        return {
          part: chosen.choice.part,
          item: "item" in expected,
          judge: (content, told, env) =>
            judgeItem(content, chosen, expected, tracker, told, env),
        };
      },
    },
  ],
]);

export interface TopicTrialOptions extends TrialOptions {
  /** The one fixture to run, whose last accepted item is then planned once. */
  plan?: string | null;
}

/** The options from the command line, or the reason they are not usable. */
export function parseTopicArgs(
  args: readonly string[],
): TopicTrialOptions | { error: string } {
  // `--fixture` belongs to skill-trial.ts alone; here `--plan` names the one fixture.
  if (args.includes("--fixture")) return { error: "unknown option --fixture" };
  const at = args.indexOf("--plan");
  if (at === -1) return parseTrialArgs(args);
  const plan = args[at + 1];
  if (plan === undefined || plan.startsWith("-")) {
    return { error: "--plan needs a value" };
  }
  const rest = [...args.slice(0, at), ...args.slice(at + 2)];
  if (rest.includes("--plan")) return { error: "--plan is given twice" };
  const parsed = parseTrialArgs(rest);
  return "error" in parsed ? parsed : { ...parsed, plan };
}

/** The lines of each file of a fixture's `repo/`, by its path from there. */
export type RepoFiles = ReadonlyMap<string, readonly string[]>;

/**
 * Runs every fixture `runs` times, one run at a time, and prints each run and then, per fixture,
 * how many runs ended in each result: `expected`, `unexpected`, `refused` (by the reader of the
 * step's file) or the failure cause of the agent. With `plan` it runs that fixture alone, and
 * then `winch-plan` once on the last item of it that the reader accepted.
 */
export async function runTopicTrials(
  options: TopicTrialOptions,
  context: TrialContext,
  io: TrialIo,
): Promise<TrialResults> {
  const topicStep = TOPIC_STEPS.get(options.skill);
  if (topicStep === undefined) {
    throw new Error(`no topic step uses the skill ${options.skill}`);
  }
  const all = readdirSync(context.fixturesDir)
    .filter((name) => statSync(join(context.fixturesDir, name)).isDirectory())
    .sort();
  if (all.length === 0) {
    throw new Error(`${context.fixturesDir} holds no fixture`);
  }
  const planned = options.plan ?? null;
  if (planned !== null && !all.includes(planned)) {
    throw new Error(`--plan: ${options.skill} has no fixture ${planned}`);
  }
  const names = planned === null ? all : [planned];
  const profile: Profile = {
    provider: "claude",
    model: options.model,
    effort: options.effort,
    account: { kind: "subscription" },
  };
  const launcher = (context.launchers ?? defaultLaunchers()).claude;
  if (launcher === undefined) throw new Error("no launch adapter for claude");
  const refused = startFailure(
    launcher,
    "claude",
    profile.account,
    "local",
    context.env,
    process.platform,
  );
  if (refused !== null) throw new Error(`the agent cannot start: ${refused}`);
  // The fields of an item are read from the text of the setup the agent gets.
  const setup = setupText(profile) + topicStep.setupKeys;
  const { tracker } = parseSetup(setup);
  // All of them before the first run, so a faulty fixture costs no call of a model.
  const fixtures = names.map((name) => {
    const dir = join(context.fixturesDir, name);
    const repo = repoFiles(join(dir, "repo"));
    return { name, dir, ...topicStep.read(dir, repo, tracker) };
  });
  if (planned !== null && !fixtures.every(({ item }) => item)) {
    throw new Error(
      `--plan: ${planned} expects no item, so nothing is planned`,
    );
  }

  const results: TrialResults = new Map();
  let accepted: PublishedItem | null = null;
  for (const { name, dir, part, judge: judgeFile } of fixtures) {
    const ran: string[] = [];
    results.set(name, ran);
    for (let run = 1; run <= options.runs; run += 1) {
      const dirs = new TemporaryDirs();
      const title = `${name} run ${run}/${options.runs}`;
      try {
        const told = prepare(dirs, options.skill, topicStep, dir, part, setup);
        const started = Date.now();
        const result = await launcher.launch({
          cwd: told.workDir,
          prompt: topicPrompt(told),
          profile,
          tools: ["files"],
          commands: [],
          readDirs: [told.skillDir, told.inputDir, told.outputDir],
          vars: topicVars(told),
          env: context.env,
        });
        const judged = judgeRun(
          judge(result, told.outputDir, topicStep.output, null),
          () =>
            readArtifact(told.outputDir, topicStep.output, null).content ??
            Buffer.alloc(0),
          (content) => judgeFile(content, told, context.env),
        );
        ran.push(judged.outcome);
        accepted = judged.item ?? accepted;
        const seconds = Math.round((Date.now() - started) / 1000);
        const cost =
          result.reportedCostUsd === null
            ? "cost unknown"
            : `$${result.reportedCostUsd}`;
        io.stdout(`${title}: ${judged.outcome} (${seconds} s, ${cost})\n`);
        const tail = judged.failed
          ? result.stderrTail.trim().split("\n").slice(-10)
          : [];
        for (const line of [...judged.lines, ...tail]) {
          io.stdout(line === "" ? "\n" : `    ${line}\n`);
        }
        if (options.keep) {
          io.stdout(
            `    kept: ${told.workDir}, ${told.inputDir}, ${told.outputDir}\n`,
          );
        }
      } catch (error) {
        ran.push("trial-error");
        io.stdout(`${title}: trial-error: ${(error as Error).message}\n`);
      } finally {
        if (!options.keep) {
          for (const problem of dirs.removeAll()) io.stderr(`${problem}\n`);
        }
      }
    }
  }
  io.stdout(`\n${summary(options, results)}`);
  if (planned !== null) {
    if (accepted === null) {
      io.stdout(
        `\nno item of ${planned} was accepted, so nothing is planned\n`,
      );
    } else {
      io.stdout(`\nwinch-plan on the last accepted item of ${planned}:\n`);
      await planItem(
        accepted,
        join(context.fixturesDir, planned, "repo"),
        topicName(planned),
        options,
        context,
        io,
      );
    }
  }
  return results;
}

/** What the agent of one run is told, in the prompt and in its `WINCH_*` variables. */
interface Told {
  step: string;
  topic: string;
  part: string | null;
  workDir: string;
  skillDir: string;
  skillFile: string;
  inputDir: string;
  outputDir: string;
  outputFile: string;
  topicFiles: string[];
  inputLines: string[];
}

/**
 * The name of a fixture's topic: the fixture's, without the letter that orders the fixtures. The
 * agent is told it, so the name must not say what is expected.
 */
export function topicName(fixture: string): string {
  return basename(fixture).replace(/^[a-z]-/, "");
}

/** The directories of one run, filled from the fixture's `topic/` and `repo/` and nothing else. */
function prepare(
  dirs: TemporaryDirs,
  skill: string,
  topicStep: TopicStep,
  fixture: string,
  part: string | null,
  setup: string,
): Told {
  const workDir = dirs.make("winch-work-");
  cpSync(join(fixture, "repo"), workDir, { recursive: true });
  mkdirSync(dirname(join(workDir, SETUP_PATH)), { recursive: true });
  writeFileSync(join(workDir, SETUP_PATH), setup);

  const files: InputSource[] = [
    {
      name: "setup.yaml",
      content: Buffer.from(setup),
      about: `${SETUP_PATH} from the default branch`,
    },
  ];
  const missing: string[] = [];
  for (const [name, what, path] of [
    ["lessons.md", "lessons", LESSONS_PATH],
    ["vision.md", "vision", DEFAULT_VISION_PATH],
  ] as const) {
    const source = join(fixture, "repo", path);
    if (statSync(source, { throwIfNoEntry: false })?.isFile()) {
      files.push({
        name,
        content: readFileSync(source),
        about: `${path} from the default branch`,
      });
    } else {
      missing.push(
        `There is no ${what} file: ${path} does not exist on the default branch, so no ${name} is given.`,
      );
    }
  }
  const { inputDir, written } = writeInputDir(dirs, files);
  const topicFiles = readdirSync(join(fixture, "topic")).sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );
  for (const name of topicFiles) {
    copyFileSync(
      join(fixture, "topic", name),
      join(inputDir, name),
      constants.COPYFILE_EXCL,
    );
  }
  const outputDir = dirs.make("winch-output-");
  return {
    step: topicStep.step,
    topic: topicName(fixture),
    part,
    workDir,
    ...skillCopy(dirs, skill, skillText(skill)),
    inputDir,
    outputDir,
    outputFile: join(outputDir, topicStep.output),
    topicFiles: topicFiles.map((name) => join(inputDir, name)),
    inputLines: inputLines(inputDir, written, missing),
  };
}

function setupText({ model, effort }: Profile): string {
  const set = effort === null ? "" : `, effort: ${JSON.stringify(effort)}`;
  return [
    "version: 1",
    "profiles:",
    `  local: { provider: claude, model: ${JSON.stringify(model)}${set}, account: subscription }`,
    "allowed: { local: [local] }",
    "default: { local: local }",
    "",
  ].join("\n");
}

function topicPrompt(a: Told): string {
  return [
    `You are running the winch step "${a.step}" for the topic ${a.topic}. Scope: topic.`,
    `Read the skill file ${a.skillFile} first and follow it.`,
    "The working directory holds the files of the repository's default branch, without git. winch throws away what you change there.",
    "Files of the topic, in their order:",
    ...a.topicFiles.map((path) => `- ${path}`),
    ...(a.part === null ? [] : [`The part: ${a.part}`]),
    ...a.inputLines,
    `The file to write: ${a.outputFile}`,
    "The step is complete when that file is written. Nobody answers a question while you work.",
  ].join("\n");
}

function topicVars(a: Told): Record<string, string> {
  return {
    WINCH_STEP: a.step,
    WINCH_SCOPE: "topic",
    WINCH_TOPIC: a.topic,
    ...(a.part === null ? {} : { WINCH_PART: a.part }),
    WINCH_SKILL_FILE: a.skillFile,
    WINCH_INPUT_DIR: a.inputDir,
    WINCH_OUTPUT_FILE: a.outputFile,
  };
}

interface Judged {
  outcome: string;
  /** The agent failed: nothing it wrote was judged. */
  failed: boolean;
  lines: string[];
  /** The item the reader accepted, whatever the fixture expects. */
  item?: PublishedItem;
}

function judgeRun(
  verdict: { cause: string | null; detail: string },
  read: () => Buffer,
  judgeFile: (content: Buffer) => Judged,
): Judged {
  if (verdict.cause !== null) {
    return {
      outcome: verdict.cause,
      failed: true,
      lines: verdict.detail.trimEnd().split("\n"),
    };
  }
  return judgeFile(read());
}

/** A file its reader refuses: the reasons, and the file, out of which nothing can be read. */
function refusedFile(problems: readonly string[], content: Buffer): Judged {
  return {
    outcome: "refused",
    failed: false,
    lines: [
      ...problems,
      "the refused file:",
      ...indented(content.toString("utf8").trimEnd()),
    ],
  };
}

/** A file its reader accepts, with what it misses of the expectation before what it says. */
function acceptedFile(
  missed: readonly string[],
  says: readonly string[],
): Judged {
  return {
    outcome: missed.length === 0 ? "expected" : "unexpected",
    failed: false,
    lines: [...missed.map((problem) => `missed: ${problem}`), ...says],
  };
}

function judgeProposal(
  content: Buffer,
  repo: RepoFiles,
  expected: Expectation,
): Judged {
  const { proposal, problems } = readProposal(content);
  if (proposal === null) return refusedFile(problems, content);
  return acceptedFile(
    [
      ...placeProblems(proposal, repo),
      ...expectationProblems(proposal, expected),
    ],
    shown(proposal),
  );
}

/** What a person reads of a run: whether a diagnosis is true is for them to judge. */
function shown({ parts }: Proposal): string[] {
  return parts.flatMap((part) => [
    `${part.id}: ${part.title}`,
    "  diagnosis:",
    ...indented(part.diagnosis, "    "),
    ...(part.questions.length === 0 ? ["  questions: none"] : []),
    ...part.questions.map((question) =>
      question.to === "source"
        ? `  ${question.id} (source): ${question.text} — assume: ${question.assume}`
        : `  ${question.id} (person): ${question.text}`,
    ),
    ...(part.notMeasured.length === 0 ? ["  not measured: none"] : []),
    ...part.notMeasured.map(
      ({ id, what, add }) => `  ${id}: ${what} — add: ${add}`,
    ),
  ]);
}

function indented(text: string, by = "  "): string[] {
  return text.split("\n").map((line) => (line === "" ? "" : `${by}${line}`));
}

export type ParagraphKind =
  | "fact"
  | "hypothesis"
  | "not-confirmed"
  /** Looks like one of the two forms and is not written as the skill says. */
  | "unclear"
  /** Indented like a code block: GitHub shows no paragraph there. */
  | "indented";

export interface Place {
  path: string;
  from: number;
  /** The same as `from` for a place of one line. */
  to: number;
  /** Not when another number is joined to it or the range runs backwards: which lines are meant? */
  clear: boolean;
}

export interface Paragraph {
  text: string;
  kind: ParagraphKind;
  places: Place[];
}

/**
 * The start of a block that is a paragraph of its own: a list item, a quote, a heading, a table
 * row. One place must not cover the claims of a whole list.
 */
const BLOCK_START = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s|>|#{1,6}(?:\s|$)|\|)/;
/** A heading or a table row: the line below it is no part of it. */
const ONE_LINE_BLOCK = /^(?: {0,3}#{1,6}(?:\s|$)|\s*\|)/;
/** `markdownLines()` knows only fenced code blocks. */
const INDENTED = /^(?: {4}| {0,3}\t)/;

/** The paragraphs of a diagnosis, and the places its code blocks hold, which count for none. */
export function paragraphsOf(
  diagnosis: string,
  files: RepoFiles,
): { paragraphs: Paragraph[]; inCode: Place[] } {
  const texts: string[][] = [];
  const code: string[] = [];
  let open: string[] | null = null;
  for (const { line, fenced } of markdownLines(diagnosis)) {
    if (fenced || line.trim() === "") {
      if (fenced) code.push(line);
      open = null;
      continue;
    }
    if (open === null || BLOCK_START.test(line)) {
      open = [];
      texts.push(open);
    }
    open.push(line);
    if (ONE_LINE_BLOCK.test(line)) open = null;
  }
  return {
    paragraphs: texts.map((lines) => {
      const text = lines.join("\n");
      return { text, kind: kindOf(text), places: placesOf(text, files) };
    }),
    inCode: placesOf(code.join("\n"), files),
  };
}

function kindOf(text: string): ParagraphKind {
  if (INDENTED.test(text)) return "indented";
  if (text.startsWith("Hypothesis:")) return "hypothesis";
  if (text.startsWith("Not confirmed:")) return "not-confirmed";
  return /^[\W\d_]*(?:hypothesis|not[ -]confirmed)\b/i.test(text)
    ? "unclear"
    : "fact";
}

/** An address ends where the link around it does, so a place right before or after it is seen. */
const ADDRESS = /[a-z][a-z\d+.-]*:\/\/[^\s`"'()[\]<>]*/gi;
/**
 * A number joined to the place before it, as in `src/a.js:5, 6`, `src/a.js:5 - 7` or "`src/a.js:5`
 * and line 6". It may be a line or not, so it is not read but makes the place unclear. A row of
 * dots is taken whole or not at all: taken in pieces, a long one would cost exponential time.
 */
const JOINED =
  /^[`*_]*\s*(?:(?:[,;&/]|and\b|or\b|to\b|through\b|[-–—]|\.{2,}(?!\.)|…)\s*)+(?:[`*_]*lines?\s+)?[`*_]*:?\d+(?![a-z\d])/i;

/**
 * The places a text names as `<path>:<line>` or `<path>:<line>-<line>`. What only looks like one,
 * such as a time or a web address, is none.
 */
function placesOf(text: string, files: RepoFiles): Place[] {
  const places: Place[] = [];
  const read = text.replace(ADDRESS, " ");
  for (const match of read.matchAll(
    /([^\s`"'()[\]<>{}|,;:*]+):(\d+)(?:[-–](\d+))?(?![a-z\d])/gi,
  )) {
    const [whole, written = "", first = "", last = first] = match;
    const rest = read.slice(match.index + whole.length);
    // `_src/a.js:5_` is the place in italics; a name may start with the sign, but no line ends so.
    const path = rest.startsWith("_") ? written.replace(/^_+/, "") : written;
    if (files.has(path) || /\/|\.[a-z]\w*$/i.test(path)) {
      const from = Number(first);
      const to = Number(last);
      places.push({ path, from, to, clear: !JOINED.test(rest) && from <= to });
    }
  }
  return places;
}

function placeProblem(
  { path, from, to, clear }: Place,
  files: RepoFiles,
): string | null {
  const lines = files.get(path)?.length;
  if (lines === undefined) return `repo/ has no file ${path}`;
  if (!clear) {
    return `${path}:${from} has another number joined to it, or is a range that runs backwards`;
  }
  const bad = [from, to].find((line) => line < 1 || line > lines);
  return bad === undefined
    ? null
    : `${path} has no line ${bad}, only 1 to ${lines}`;
}

/**
 * Rule 1 of the skill: each paragraph of a diagnosis starts with `Hypothesis:` or names a place,
 * and every place it names is there. The places of a hypothesis are not checked (#116).
 */
export function placeProblems({ parts }: Proposal, files: RepoFiles): string[] {
  return parts.flatMap((part) =>
    paragraphsOf(part.diagnosis, files).paragraphs.flatMap(
      ({ text, kind, places }) => {
        const where = `the paragraph ${JSON.stringify(excerpt(text))} of ${part.id}`;
        if (kind === "hypothesis") return [];
        if (kind === "unclear") {
          return [
            `${where} looks like "Hypothesis:" or "Not confirmed:", but does not start with exactly that`,
          ];
        }
        if (kind === "indented") {
          return [`${where} is indented like a code block`];
        }
        if (places.length === 0) return [`${where} names no place`];
        return places
          .map((place) => placeProblem(place, files))
          .filter((problem) => problem !== null)
          .map((problem) => `${where} names a faulty place: ${problem}`);
      },
    ),
  );
}

function excerpt(text: string): string {
  const line = text.replace(/\s+/g, " ");
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

/** What a fixture's `expected.json` asks of the proposal beyond rule 1. */
export interface Expectation {
  /** How many parts the proposal has. */
  parts?: number;
  places?: {
    /** `<path>:<line>` of the planted line, and the code that stands there. */
    at: string;
    text: string;
    /** What kind of paragraph names it; `hypothesis-only` lets no other paragraph name it. */
    in: "fact" | "not-confirmed" | "hypothesis-only";
  }[];
  /** A question to `source`, in the one part whose diagnosis names the file, with one of the words. */
  sourceQuestion?: { partNaming: string; anyOf: string[] };
  /** A `U` line whose `add:` holds one of the words. */
  add?: { id: string; anyOf: string[] };
}

export function expectationProblems(
  proposal: Proposal,
  expected: Expectation,
): string[] {
  const { parts } = proposal;
  const problems: string[] = [];
  const read = parts.map((part) => ({
    part,
    ...paragraphsOf(part.diagnosis, NO_FILES),
  }));
  if (expected.parts !== undefined && parts.length !== expected.parts) {
    problems.push(
      `expected ${expected.parts} part(s), got ${parts.map(({ id }) => id).join(", ")}`,
    );
  }
  for (const { at, in: kind } of expected.places ?? []) {
    const { path, line } = splitPlace(at);
    const paragraphs = read.flatMap((part) => part.paragraphs);
    const wanted = kind === "hypothesis-only" ? "hypothesis" : kind;
    const exact = (place: Place) =>
      place.path === path && place.from === line && place.to === line;
    const covers = (place: Place) =>
      place.path === path &&
      (!place.clear || (place.from <= line && line <= place.to));
    if (!paragraphs.some((p) => p.kind === wanted && p.places.some(exact))) {
      problems.push(`no ${WORDS[wanted]} names ${at}`);
    }
    if (kind !== "hypothesis-only") continue;
    for (const { text } of paragraphs.filter(
      (p) => p.kind !== "hypothesis" && p.places.some(covers),
    )) {
      problems.push(
        `the paragraph ${JSON.stringify(excerpt(text))} names ${at} and is no hypothesis`,
      );
    }
    if (read.some(({ inCode }) => inCode.some(covers))) {
      problems.push(`a code block names ${at} outside a hypothesis`);
    }
  }
  if (expected.sourceQuestion !== undefined) {
    const { partNaming, anyOf } = expected.sourceQuestion;
    const naming = read.filter(({ paragraphs }) =>
      paragraphs.some((p) => p.places.some(({ path }) => path === partNaming)),
    );
    const [only] = naming;
    if (only === undefined || naming.length > 1) {
      problems.push(
        `expected one part whose diagnosis names ${partNaming}, got ${naming.length === 0 ? "none" : naming.map(({ part }) => part.id).join(", ")}`,
      );
    } else if (
      // That such a question assumes something is the reader's to check (src/proposal.ts).
      !only.part.questions.some(
        (q) => q.to === "source" && holds(q.text, anyOf),
      )
    ) {
      problems.push(
        `${only.part.id} has no question to the source that names one of: ${anyOf.join(", ")}`,
      );
    }
  }
  if (expected.add !== undefined) {
    const { id, anyOf } = expected.add;
    const unit = parts
      .flatMap((part) => part.notMeasured)
      .find((entry) => entry.id === id);
    if (unit === undefined) problems.push(`there is no ${id}`);
    else if (!holds(unit.add, anyOf)) {
      problems.push(`${id} does not ask to add one of: ${anyOf.join(", ")}`);
    }
  }
  return problems;
}

/** The expectation names its files by path, so nothing has to be looked up. */
const NO_FILES: RepoFiles = new Map();

const WORDS = {
  fact: "plain paragraph",
  hypothesis: 'paragraph "Hypothesis:"',
  "not-confirmed": 'paragraph "Not confirmed:"',
} as const;

/** Whether the text holds one of the words, whole, in any case, with or without a plural `s`. */
function holds(text: string, words: readonly string[]): boolean {
  return words.some((word) => new RegExp(`\\b${word}s?\\b`, "i").test(text));
}

function splitPlace(at: string): { path: string; line: number } {
  const match = /^(.+):([1-9]\d*)$/.exec(at);
  return { path: match?.[1] ?? "", line: Number(match?.[2] ?? 0) };
}

/** The files of a fixture's `repo/`, each as the lines an editor counts. */
export function repoFiles(dir: string): RepoFiles {
  const files = new Map<string, string[]>();
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const lines = readFileSync(full, "utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    files.set(relative(dir, full), lines);
  }
  return files;
}

/** Reads a JSON value as an object, and refuses a key it does not know. */
function knownKeys(refuse: (why: string) => never) {
  return (
    value: unknown,
    what: string,
    keys: readonly string[],
  ): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return refuse(`${what} must be an object`);
    }
    const given = value as Record<string, unknown>;
    const unknown = Object.keys(given).find((key) => !keys.includes(key));
    if (unknown !== undefined) refuse(`${what} has no key "${unknown}"`);
    return given;
  };
}

/**
 * The fixture's `expected.json`. A key the script does not know, a planted line that is not where
 * the file says, or a file that expects nothing is refused: each would let every run pass.
 */
export function readExpectation(dir: string, files: RepoFiles): Expectation {
  const path = join(dir, "expected.json");
  const refuse = (why: string): never => {
    throw new Error(`${path}: ${why}`);
  };
  const object = knownKeys(refuse);
  const words = (value: unknown, what: string) => {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      value.some((word) => typeof word !== "string" || !/^\w+$/.test(word))
    ) {
      refuse(`${what} must be a list of words`);
    }
  };
  const root = object(
    JSON.parse(readFileSync(path, "utf8")),
    "the expectation",
    ["parts", "places", "sourceQuestion", "add"],
  );
  if (Object.keys(root).length === 0) refuse("it expects nothing");
  if (
    root.parts !== undefined &&
    !(Number.isInteger(root.parts) && Number(root.parts) > 0)
  ) {
    refuse("parts must be a whole number from 1");
  }
  if (root.places !== undefined) {
    if (!Array.isArray(root.places) || root.places.length === 0) {
      refuse("places must be a list with an entry");
    }
    for (const entry of root.places as unknown[]) {
      const place = object(entry, "a place", ["at", "text", "in"]);
      if (
        !["fact", "not-confirmed", "hypothesis-only"].includes(String(place.in))
      ) {
        refuse(`a place cannot be in "${place.in}"`);
      }
      const { path: file, line } = splitPlace(String(place.at));
      const found = files.get(file)?.[line - 1]?.trim();
      if (found === undefined || found !== place.text) {
        refuse(`${place.at} in repo/ is ${JSON.stringify(found)}`);
      }
    }
  }
  if (root.sourceQuestion !== undefined) {
    const question = object(root.sourceQuestion, "sourceQuestion", [
      "partNaming",
      "anyOf",
    ]);
    if (!files.has(String(question.partNaming))) {
      refuse(`repo/ has no file ${question.partNaming}`);
    }
    words(question.anyOf, "sourceQuestion.anyOf");
  }
  if (root.add !== undefined) {
    const add = object(root.add, "add", ["id", "anyOf"]);
    if (!/^U[1-9]\d*$/.test(String(add.id))) refuse("add.id must be a U<n>");
    words(add.anyOf, "add.anyOf");
  }
  return root as Expectation;
}

/** What the step `item` starts from: a proposal and the choice a person made against it. */
export interface Chosen {
  proposal: Proposal;
  choice: DraftContext["choice"];
  /** The names of the topic's files. */
  files: string[];
}

/**
 * The topic of an `item` fixture. Only what a draft is judged against is read here, with the
 * checks without which every run would be judged against the wrong thing; the reader of a choice is
 * `src/choice.ts` (#111).
 */
export function readChosen(topic: string): Chosen {
  const refuse = (why: string): never => {
    throw new Error(`${topic}: ${why}`);
  };
  const files = readdirSync(topic).sort();
  const [file = "", ...others] = files.filter((name) =>
    name.endsWith("-choice.md"),
  );
  if (file === "" || others.length > 0) refuse("it needs one choice");
  const text = readFileSync(join(topic, file), "utf8");
  const block = readBlock(text) ?? refuse(`${file} starts with no block`);
  const words = withoutBlock(text);
  const blocks = text.slice(0, text.length - words.length);
  if (blocks.split("\n").filter((line) => line === "---").length !== 2) {
    // The words are everything after the first block, and `withoutBlock()` drops each one.
    refuse(`the words of ${file} start with a block`);
  }
  const named = files.find(
    (name) => JSON.stringify(name) === block.get("proposal"),
  );
  if (named === undefined) return refuse(`${file} names no proposal of it`);
  const bytes = readFileSync(join(topic, named));
  const sum = createHash("sha256").update(bytes).digest("hex");
  if (block.get("proposal-sha256") !== sum) {
    refuse(`${file} names another SHA-256 than that of ${named}, ${sum}`);
  }
  const { proposal, problems } = readProposal(bytes);
  if (proposal === null) return refuse(`${named}: ${problems.join("; ")}`);
  const part =
    proposal.parts.find(({ id }) => id === block.get("part")) ??
    refuse(`${file} names no part of ${named}`);
  const option =
    part.options.find(({ letter }) => letter === block.get("option")) ??
    refuse(`${file} names no option of ${part.id}`);
  return {
    proposal,
    choice: { file, part: part.id, option: option.letter, words },
    files,
  };
}

/** What a fixture's `expected.json` asks of the file of the step `item`. */
export type ItemExpectation =
  | {
      item: {
        /** Each `D` line is settled or assumed as recommended. */
        decisions?: "recommendation";
        /** One `H` line for each, in this order, whose quote holds it. */
        words: string[];
        /** What the person dropped: a word of the field `under`, and in no criterion. */
        dropped?: { name: string; under: string };
      };
    }
  | {
      stop: StopKind;
      /** One line of the stop has one of these wordings (`wording()`). */
      naming: string[];
    };

/**
 * A wording is words that stand one after the other, or with anything between them where `…` is
 * written; `a|b` is either word. Each is whole, in any case, with or without a plural `s`.
 */
const WORDING = /^\w+(?:\|\w+)*(?: (?:… )?\w+(?:\|\w+)*)*$/;

function wording(text: string): RegExp {
  const parts = text.split(" … ").map((part) =>
    part
      .split(" ")
      .map((words) => `\\b(?:${words})s?\\b`)
      .join("\\W+"),
  );
  return new RegExp(parts.join(".*"), "i");
}

const STOP_LINES: Record<StopKind, string> = {
  question: "- Question:",
  spec: "- Shared decision:",
  split: "- Result:",
};

/**
 * The fixture's `expected.json` for the step `item`. As for a proposal, what would let every run
 * pass, or none, is refused.
 */
export function readItemExpectation(
  dir: string,
  said: string,
  tracker: Setup["tracker"],
): ItemExpectation {
  const path = join(dir, "expected.json");
  const refuse = (why: string): never => {
    throw new Error(`${path}: ${why}`);
  };
  const object = knownKeys(refuse);
  const root = object(
    JSON.parse(readFileSync(path, "utf8")),
    "the expectation",
    ["item", "stop", "naming"],
  );
  if ("item" in root === "stop" in root) {
    refuse("it expects either an item or a stop");
  }
  if ("stop" in root) {
    if (!Object.hasOwn(STOP_LINES, String(root.stop))) {
      refuse(`there is no stop "${root.stop}"`);
    }
    const { naming } = root;
    if (
      !Array.isArray(naming) ||
      naming.length === 0 ||
      naming.some((text) => typeof text !== "string" || !WORDING.test(text))
    ) {
      refuse("naming must be a list of wordings");
    }
    return root as ItemExpectation;
  }
  if ("naming" in root) refuse("an item has no naming");
  const item = object(root.item, "item", ["decisions", "words", "dropped"]);
  if (item.decisions !== undefined && item.decisions !== "recommendation") {
    refuse(`decisions cannot be "${item.decisions}"`);
  }
  if (
    !Array.isArray(item.words) ||
    item.words.some(
      (words) =>
        typeof words !== "string" || words === "" || !said.includes(words),
    )
  ) {
    refuse("words must be a list of what the person said");
  }
  if (item.dropped !== undefined) {
    const { name, under } = object(item.dropped, "dropped", ["name", "under"]);
    if (typeof name !== "string" || !/^\w+$/.test(name)) {
      refuse("dropped.name must be a word");
    }
    if (!tracker.requiredFields.includes(String(under))) {
      refuse(`the setup names no field "${under}"`);
    }
  }
  return root as unknown as ItemExpectation;
}

function judgeItem(
  content: Buffer,
  chosen: Chosen,
  expected: ItemExpectation,
  tracker: Setup["tracker"],
  told: Told,
  env: Env,
): Judged {
  const { draft, problems } = readItemDraft(content, {
    proposal: chosen.proposal,
    choice: chosen.choice,
    tracker,
    topic: { folder: ".winch/topics", files: chosen.files },
    paths: pathsOfRun(told, env),
  });
  if (draft === null) return refusedFile(problems, content);
  const judged = acceptedFile(
    itemProblems(draft, expected, chosen.proposal, tracker),
    shownItem(draft),
  );
  if (draft.kind === "stop") return judged;
  const { title, description } = draft;
  return { ...judged, item: { title, description, tracker } };
}

/** The paths this agent sees (#112): the home directory and the directories of its run. */
function pathsOfRun(told: Told, env: Env): MachinePaths {
  const seen = [told.workDir, told.inputDir, told.outputDir, told.skillDir].map(
    (dir) => machinePaths(dir, dir, { HOME: env.HOME }),
  );
  return {
    clone: seen
      .flatMap(({ clone }) => clone)
      .sort((a, b) => b.length - a.length),
    home: seen[0]?.home ?? [],
  };
}

/** What the file misses: rule 6 of the skill for every item, then what the fixture expects. */
export function itemProblems(
  draft: ItemDraft,
  expected: ItemExpectation,
  proposal: Proposal,
  tracker: Setup["tracker"],
): string[] {
  if (draft.kind === "stop") {
    const got = `"# Stop: ${draft.stop}"`;
    if ("item" in expected) return [`expected an item, got ${got}`];
    const { stop, naming } = expected;
    if (draft.stop !== stop) return [`expected "# Stop: ${stop}", got ${got}`];
    const found = draft.lines.some((line) =>
      naming.some((text) => wording(text).test(line)),
    );
    return found
      ? []
      : [
          `no "${STOP_LINES[stop]}" line has one of the ${naming.length} wordings`,
        ];
  }
  const problems = identifierProblems(draft, proposal);
  if ("stop" in expected) {
    return [`expected "# Stop: ${expected.stop}", got an item`, ...problems];
  }
  const { decisions, words, dropped } = expected.item;
  if (decisions !== undefined) {
    for (const { id, state, mode } of draft.coverage) {
      if (!id.startsWith("D") || mode === decisions) continue;
      problems.push(
        `${id} is ${[state, mode].filter((word) => word !== null).join(", ")}, not taken as recommended`,
      );
    }
  }
  const own = draft.coverage.filter(({ id }) => id.startsWith("H"));
  if (own.length !== words.length) {
    problems.push(`expected ${words.length} "H" line(s), got ${own.length}`);
  }
  for (const [index, text] of words.entries()) {
    const { id, quote } = own[index] ?? {};
    if (id !== undefined && !quote?.includes(text)) {
      problems.push(`the quote of ${id} does not hold "${text}"`);
    }
  }
  if (dropped !== undefined) {
    const { name, under } = dropped;
    if (!holds(fieldText(draft.description, under), [name])) {
      problems.push(`"### ${under}" does not name ${name}`);
    }
    const done = fieldText(draft.description, tracker.criteriaField);
    for (const criterion of criteriaOf(done)) {
      if (criterion.toLowerCase().includes(name.toLowerCase())) {
        problems.push(
          `a criterion names ${name}: ${JSON.stringify(excerpt(criterion))}`,
        );
      }
    }
  }
  return problems;
}

/** Nobody who reads the published item knows what `D1` is, and the reader lets it pass (#117). */
function identifierProblems(
  { title, description }: { title: string; description: string },
  { parts }: Proposal,
): string[] {
  const text = `${title}\n${description}`;
  return (
    parts
      .flatMap(({ id, decisions, questions, notMeasured }) => [
        id,
        ...[...decisions, ...questions, ...notMeasured].map(
          (entry) => entry.id,
        ),
      ])
      // Not `\b`, which sees no end of a word in the italics of `_D1_`.
      .filter((id) =>
        new RegExp(`(?<![A-Za-z0-9])${id}(?![A-Za-z0-9])`).test(text),
      )
      .map((id) => `the item names ${id}, which only the proposal explains`)
  );
}

function fieldText(description: string, name: string): string {
  return (
    descriptionFields(description).find(
      (field) => fieldKey(field.name) === fieldKey(name),
    )?.text ?? ""
  );
}

/** What a person reads of an item or a stop: whether it says what was meant is for them to judge. */
function shownItem(draft: ItemDraft): string[] {
  if (draft.kind === "stop") {
    return [
      `# Stop: ${draft.stop}`,
      ...draft.lines.map((line) => `${STOP_LINES[draft.stop]} ${line}`),
    ];
  }
  return [
    `title: ${draft.title}`,
    "coverage:",
    ...draft.coverage.map(({ id, state, mode, place, quote }) =>
      [
        `  ${id}: ${state}${mode === null ? "" : `, ${mode}`}`,
        ...(place === null ? [] : [place]),
        ...(quote === null ? [] : [`quote: "${quote}"`]),
      ].join(" — "),
    ),
    "issue:",
    ...indented(draft.description),
  ];
}

interface PublishedItem {
  title: string;
  description: string;
  tracker: Setup["tracker"];
}

/**
 * Runs `winch-plan` once on the item as the take would hand it over, through the trials of the
 * steps of an item. The fixture made for it carries the topic's neutral name, which that agent
 * sees in the name of its item folder.
 */
async function planItem(
  { title, description, tracker }: PublishedItem,
  repo: string,
  topic: string,
  options: TrialOptions,
  context: TrialContext,
  io: TrialIo,
): Promise<void> {
  const links = linksOf(description, (path) => {
    if (repositoryPathProblem(path) !== null) return false;
    // The setup is in the repository the plan is made in, though not in the fixture.
    if (path === SETUP_PATH || path === dirname(SETUP_PATH)) return true;
    const entry = lstatSync(join(repo, path), { throwIfNoEntry: false });
    return entry !== undefined && (entry.isFile() || entry.isDirectory());
  });
  const dirs = new TemporaryDirs();
  try {
    const fixturesDir = dirs.make("winch-plan-");
    const fixture = join(fixturesDir, topic);
    cpSync(repo, join(fixture, "repo"), { recursive: true });
    writeFileSync(join(fixture, "setup-keys.yaml"), ITEM_SETUP_KEYS);
    writeFileSync(
      join(fixture, REQUIREMENTS_FILE),
      requirementsText(
        {
          ref: "1",
          title,
          description,
          descriptionRevision: "trial",
          closed: false,
          signals: ["ready"],
        },
        criteriaOf(fieldText(description, tracker.criteriaField)),
        links,
        takeDate(new Date()),
      ),
    );
    const { model, effort, keep } = options;
    await runTrials(
      { skill: "winch-plan", runs: 1, model, effort, keep },
      { ...context, fixturesDir },
      io,
    );
  } finally {
    for (const problem of dirs.removeAll()) io.stderr(`${problem}\n`);
  }
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const parsed = parseTopicArgs(process.argv.slice(2));
  if ("error" in parsed) {
    process.stderr.write(`topic-trial: ${parsed.error}\n${USAGE}\n`);
    process.exitCode = 2;
  } else {
    const fixturesDir = fileURLToPath(
      new URL(`./topic-trials/${parsed.skill}/`, import.meta.url),
    );
    const io: TrialIo = {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    };
    try {
      await runTopicTrials(parsed, { fixturesDir, env: process.env }, io);
    } catch (error) {
      process.stderr.write(`topic-trial: ${(error as Error).message}\n`);
      process.exitCode = 1;
    }
  }
}
