// winch's action `pull-request` (#44): once the last phase of the admitted plan is done, the
// item's pull request opens with a body built from the item's files as the item branch's commit
// holds them, and its metrics comment takes in every attempt made before it. docs/architecture.md,
// "Publishing" and "The pull request after the last phase", says why each rule is as it is.

import { placeFromEnv } from "./check.ts";
import {
  checkCompleteness,
  conditionsOf,
  phaseTitle,
  sectionText,
} from "./completeness.ts";
import type { CommentContent, Section, Table } from "./content/model.ts";
import { fileAt, gitBytes, gitOrFail } from "./git.ts";
import {
  findMachinePaths,
  type MachinePaths,
  machinePathPlaces,
  machinePathText,
} from "./machine-paths.ts";
import { itemJournal } from "./metrics-branch.ts";
import { type ItemJournal, metricsContent } from "./metrics-comment.ts";
import { CHECKS_SECTION } from "./phase.ts";
import { openedEvent, stateContent } from "./publish.ts";
import {
  commitItem,
  type ItemSession,
  pushItem,
  REQUIREMENTS_FILE,
  type StepIo,
} from "./step.ts";
import { ActionError } from "./stop.ts";
import type { Item } from "./tracker/contract.ts";

const PREFIX = "winch run";

/** A path the item branch changed against its base. */
export interface ChangedPath {
  /** `added`, `changed`, `deleted` or `type changed`. */
  change: string;
  path: string;
  /** Git holds the path as a submodule (mode 160000) at either end of the change. */
  submodule?: boolean;
}

/** A phase that is done, with its file as the branch holds it. */
export interface PhaseProof {
  phase: number;
  /** The title of the plan's `## Phase <n> — <title>`; null when the plan has none. */
  title: string | null;
  commit: string;
  fixAttempts: number;
  /** The phase's file, relative to the repository root. */
  path: string;
  /** Its text; null when the branch holds no such file. */
  text: string | null;
}

/** Everything the body is built from; each text as the item branch's commit holds it. */
export interface BodyInput {
  item: Item;
  branch: string;
  base: string;
  itemDir: string;
  plan: string;
  phases: readonly PhaseProof[];
  changed: readonly ChangedPath[];
  /** The setup's `checks`. */
  checks: readonly string[];
  /** The plan's conditions `check: human`, as `phase <n>: <condition>`. */
  human: readonly string[];
  /** The plan's conditions `check: agent-product`, as `phase <n>: <condition>`. */
  product: readonly string[];
}

/**
 * What the cut may shorten, in the order it shortens them: the agent's text (`## End state` of the
 * plan, `## Conditions` of a phase), then the list of changed files, then the output of winch's
 * checks. winch's own lines and the plan's conditions for a person and not checked are never cut.
 */
const CUT_ORDER = ["agent", "changed", "checks"] as const;

type Cuttable = (typeof CUT_ORDER)[number];

/** Lines of a section, with whether and when the cut may shorten them. */
interface Block {
  lines: string[];
  /** null: never cut. */
  cuttable: Cuttable | null;
  /** Where the whole text is, said when the block was cut. */
  source: string;
  cut: boolean;
}

/** A section of the body. */
interface Part {
  heading: string;
  blocks: Block[];
  table?: Table;
}

/** The two lines that open `Phases`, word for word. */
const PHASES_INTRO = [
  "winch ran the setup's checks after each phase and committed the phase only with every check green.",
  "See the listed files for the output of the checks and for how the agent shows each condition; winch does not check the agent's text.",
];

function kept(lines: string[]): Block {
  return { lines, cuttable: null, source: "", cut: false };
}

function cuttable(lines: string[], kind: Cuttable, source: string): Block {
  return { lines, cuttable: kind, source, cut: false };
}

/**
 * The basenames of the configuration files that decide what a test runner, a linter, a
 * formatter or a type check does. A list rather than a rule: winch cannot know every tool, and a
 * reader can see which names it knows (docs/architecture.md, "Which files decide what the checks
 * do").
 */
const CONFIGURATION: readonly RegExp[] = [
  /^tsconfig(?:\..+)?\.json$/,
  /^jsconfig(?:\..+)?\.json$/,
  /^biome\.jsonc?$/,
  /^\.eslintrc(?:\..+)?$/,
  /^eslint\.config\.[cm]?[jt]s$/,
  /^\.eslintignore$/,
  /^\.prettierrc(?:\..+)?$/,
  /^prettier\.config\.[cm]?[jt]s$/,
  /^\.prettierignore$/,
  /^\.stylelintrc(?:\..+)?$/,
  /^\.markdownlint(?:-cli2)?(?:\..+)?$/,
  /^(?:jest|vitest|vite|playwright|cypress|karma|ava|stylelint|babel)\.config\.(?:[cm]?[jt]s|json)$/,
  /^\.babelrc(?:\..+)?$/,
  /^vitest\.workspace\.[cm]?[jt]s$/,
  /^\.mocharc(?:\..+)?$/,
  /^\.(?:nyc|c8)rc(?:\..+)?$/,
  /^deno\.jsonc?$/,
  /^(?:pytest|mypy|tox)\.ini$/,
  /^setup\.cfg$/,
  /^pyproject\.toml$/,
  /^noxfile\.py$/,
  /^\.flake8$/,
  /^\.?ruff\.toml$/,
  /^\.pylintrc$/,
  /^\.coveragerc$/,
  /^\.rubocop\.yml$/,
  /^\.golangci\.ya?ml$/,
  /^(?:clippy|rustfmt|\.rustfmt)\.toml$/,
  /^(?:GNUmakefile|[Mm]akefile|justfile|Taskfile\.ya?ml)$/,
];

/** Lockfiles: they decide which versions of the tools the checks run. */
const LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
]);

const WHY = {
  packageJson: "its scripts and dependencies decide what the npm commands run",
  named: "a command of the setup's checks names it",
  lockfile: "it decides which versions of the tools the checks run",
  configuration: "test or lint configuration",
  test: "a test",
} as const;

/** Why a submodule stands first under "To look at" (#186). */
const WHY_SUBMODULE =
  "a submodule: the diff shows which commit it names, not what that commit holds";

/** The order of "To look at": a test last, so the cut drops tests before anything else. */
const WHY_ORDER: readonly string[] = [
  WHY.packageJson,
  WHY.named,
  WHY.lockfile,
  WHY.configuration,
  WHY.test,
];

/** Directory names that hold tests in the usual layouts. */
const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "specs"]);

/**
 * Why a changed path decides what the checks do, or null when winch does not recognise it as
 * such: a `package.json` (its scripts are what `npm test` and the like run), a file a command of
 * the setup's `checks` names, a lockfile, a test, or test and lint configuration. Recognised by
 * its path alone: winch reads none of these files.
 */
export function steersChecks(
  path: string,
  checks: readonly string[],
): string | null {
  const parts = path.split("/");
  const name = parts.at(-1) ?? "";
  if (name === "package.json") return WHY.packageJson;
  if (checks.some((command) => namedBy(command, path))) return WHY.named;
  if (LOCKFILES.has(name)) return WHY.lockfile;
  // Configuration first: a test directory's tsconfig.json steers the checks as configuration.
  if (CONFIGURATION.some((pattern) => pattern.test(name))) {
    return WHY.configuration;
  }
  if (
    parts.slice(0, -1).some((dir) => TEST_DIRS.has(dir)) ||
    /\.(?:test|spec)\./.test(name) ||
    /_test\./.test(name) ||
    /^test_.+\.py$/.test(name) ||
    name === "conftest.py"
  ) {
    return WHY.test;
  }
  return null;
}

/** Whether the command names the path as one of its words, with or without a leading `./`. */
function namedBy(command: string, path: string): boolean {
  return command
    .split(/[\s;&|<>()'"`=]+/)
    .some((word) => word.replace(/^(?:\.\/)+/, "") === path);
}

/** The non-blank lines of a Markdown text, without blanks at their ends. */
function textLines(text: string): string[] {
  return text
    .split(/\r\n|\n|\r/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
}

/** `phase 2: <condition>` as `Phase 2: <condition>`. */
function phaseLabel(line: string): string {
  return line.replace(/^phase /, "Phase ");
}

function parts(input: BodyInput): Part[] {
  const planPath = `${input.itemDir}/plan.md`;
  const planSource = `${planPath} on ${input.branch}`;
  const endState = sectionText(input.plan, "End state");
  const result: Part[] = [
    {
      heading: "End state",
      blocks: [
        endState === null
          ? kept([`${planPath} has no "## End state".`])
          : cuttable(
              // The renderer writes its own list marker: one leading `- ` or `* ` goes.
              textLines(endState).map((line) => line.replace(/^[-*] /, "")),
              "agent",
              planSource,
            ),
      ],
    },
  ];
  const sentences: string[] = [];
  for (const phase of input.phases) {
    if (phase.text === null) {
      sentences.push(`${phase.path} is not on ${input.branch}.`);
      continue;
    }
    if (sectionText(phase.text, CHECKS_SECTION) === null) {
      sentences.push(`${phase.path} has no "## ${CHECKS_SECTION}".`);
    }
    if (sectionText(phase.text, "Conditions") === null) {
      sentences.push(`${phase.path} has no "## Conditions".`);
    }
  }
  const phaseSections: Part[] = [];
  for (const phase of input.phases) {
    const source = `${phase.path} on ${input.branch}`;
    const blocks: Block[] = [
      kept([
        `Commit: ${phase.commit}`,
        `File: ${phase.path}`,
        ...(phase.fixAttempts > 0
          ? [`Fix attempts after red checks: ${phase.fixAttempts}`]
          : []),
      ]),
    ];
    if (phase.text === null) {
      blocks.push(kept([`${phase.path} is not on ${input.branch}.`]));
    } else {
      const checks = sectionText(phase.text, CHECKS_SECTION);
      const conditions = sectionText(phase.text, "Conditions");
      blocks.push(
        kept([
          "Checks by winch, its own run after the agent; the phase was committed only with every check green:",
        ]),
        checks === null
          ? kept([`${phase.path} has no "## ${CHECKS_SECTION}".`])
          : cuttable(textLines(checks), "checks", source),
        kept([
          "Conditions, as the agent wrote them; winch does not check this text. A condition shown by reading has no command; one the agent left to winch's checks has its result only in the checks above:",
        ]),
        conditions === null
          ? kept([`${phase.path} has no "## Conditions".`])
          : cuttable(textLines(conditions), "agent", source),
      );
    }
    phaseSections.push({
      heading:
        phase.title === null || phase.title === ""
          ? `Phase ${phase.phase}`
          : `Phase ${phase.phase}: ${phase.title}`,
      blocks,
    });
  }
  const submodules = input.changed
    .filter((entry) => entry.submodule === true)
    .map((entry) => `${entry.path} (${entry.change}): ${WHY_SUBMODULE}`);
  const ordinary = input.changed
    .filter((entry) => entry.submodule !== true)
    .map((entry) => ({ entry, why: steersChecks(entry.path, input.checks) }))
    .filter(
      (listed): listed is { entry: ChangedPath; why: string } =>
        listed.why !== null,
    )
    .sort((a, b) => WHY_ORDER.indexOf(a.why) - WHY_ORDER.indexOf(b.why))
    .map(({ entry, why }) => `${entry.path} (${entry.change}): ${why}`);
  const files = [...submodules, ...ordinary];
  const human = input.human.map(
    (line) =>
      `${phaseLabel(line)} (check: human: a person checks it; winch does not record that a person did)`,
  );
  result.push({
    heading: "To look at",
    blocks:
      files.length === 0 && human.length === 0
        ? [
            kept([
              "Nothing: the item branch changes no file that decides what the checks do, and the plan marks no condition check: human.",
            ]),
          ]
        : [
            cuttable(
              files,
              "changed",
              `the output of git diff --name-status --no-renames ${input.base}...${input.branch}`,
            ),
            kept(human),
          ],
  });
  const product = input.product.map(
    (line) =>
      `${phaseLabel(line)} (check: agent-product: no step looks at a running product yet)`,
  );
  result.push({
    heading: "Not checked",
    blocks: [
      kept(
        product.length === 0
          ? [
              "Nothing: the plan marks no condition check: agent-product, the only kind no step checks yet.",
            ]
          : product,
      ),
    ],
  });
  result.push({
    heading: "Phases",
    blocks: [kept([...PHASES_INTRO, ...sentences])],
    table: {
      columns: ["Phase", "Commit", "Fix attempts", "File"],
      rows: input.phases.map((phase) => [
        phase.title === null || phase.title === ""
          ? String(phase.phase)
          : `${phase.phase}: ${phase.title}`,
        phase.commit,
        String(phase.fixAttempts),
        phase.path,
      ]),
    },
  });
  // Until the copied text of the phase files goes (phase 2), their sections follow `Phases`.
  result.push(...phaseSections);
  return result;
}

function contentOf(input: BodyInput, all: readonly Part[]): CommentContent {
  return {
    title: input.item.title,
    fields: [
      { name: "Item", value: input.item.ref },
      { name: "Branch", value: input.branch },
      { name: "Base", value: input.base },
      { name: "Phases", value: String(input.phases.length) },
    ],
    sections: all.map(
      (part): Section => ({
        heading: part.heading,
        ...(part.table === undefined ? {} : { table: part.table }),
        lines: part.blocks.flatMap((block) => [
          ...block.lines,
          ...(block.cut
            ? [
                `Cut here to fit the host's limit for a body; the whole text is in ${block.source}.`,
              ]
            : []),
        ]),
      }),
    ),
  };
}

/** Longer than this, a single line left in a block is halved; shorter, it is dropped. */
const SHORTEST_HALVED = 200;

/** The block the cut shortens next: the longest of the first kind in `CUT_ORDER` with any line. */
function nextToCut(all: readonly Part[]): Block | undefined {
  const blocks = all.flatMap((part) => part.blocks);
  for (const kind of CUT_ORDER) {
    const longest = blocks
      .filter((block) => block.cuttable === kind && block.lines.length > 0)
      .sort((a, b) => size(b.lines) - size(a.lines))[0];
    if (longest !== undefined) return longest;
  }
  return undefined;
}

/**
 * The pull request's body: the item's title, then `## End state` of the plan, one section of
 * proof for each phase (its commit, winch's checks and the agent's conditions), "To look at" and
 * "Not checked". When `fits` refuses it, the cut shortens the blocks in the order of `CUT_ORDER`,
 * the longest of a kind first, from its end: a block of several lines loses its second half, a
 * single line longer than `SHORTEST_HALVED` characters is halved, a shorter one is dropped. Each
 * block cut ends with a line saying where the whole text is. Throws when nothing is left to cut
 * and the body still does not fit.
 */
export function pullRequestContent(
  input: BodyInput,
  fits: (body: CommentContent) => boolean = () => true,
): CommentContent {
  const all = parts(input);
  for (;;) {
    const content = contentOf(input, all);
    if (fits(content)) return content;
    const block = nextToCut(all);
    if (block === undefined) {
      throw new Error(
        "the pull request's body does not fit the host's limit even with all text from the item's files cut",
      );
    }
    block.cut = true;
    const [only] = block.lines;
    if (block.lines.length > 1) {
      block.lines = block.lines.slice(0, Math.floor(block.lines.length / 2));
    } else if (only !== undefined && only.length > SHORTEST_HALVED) {
      const characters = Array.from(only);
      block.lines = [
        `${characters.slice(0, Math.floor(characters.length / 2)).join("")} …`,
      ];
    } else {
      block.lines = [];
    }
  }
}

function size(lines: readonly string[]): number {
  return lines.reduce((sum, line) => sum + line.length, 0);
}

const CHANGES: Readonly<Record<string, string>> = {
  A: "added",
  M: "changed",
  D: "deleted",
  T: "type changed",
};

/**
 * The paths the item branch changed against its base (the commit where it left the default
 * branch), deletions included, a rename as a deletion and an addition; the item folder, winch's,
 * is left out.
 */
export function changedPaths(
  session: ItemSession,
  base: string,
): ChangedPath[] {
  const { repoDir, env, tip, itemDir } = session;
  const from = gitOrFail(
    repoDir,
    ["merge-base", base, tip],
    `cannot find where ${session.branch.branch} left the default branch`,
    env,
  );
  // A submodule that `ignore` hides is listed all the same, and its mode is read from `--raw`.
  const fields = gitBytes(
    repoDir,
    [
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      "--ignore-submodules=none",
      from,
      tip,
      "--",
    ],
    `cannot list what ${session.branch.branch} changed`,
    env,
  )
    .toString("utf8")
    .split("\0");
  const changed: ChangedPath[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const entry = /^:(\d+) (\d+) \S+ \S+ (\S+)$/.exec(fields[i] ?? "");
    const path = fields[i + 1] ?? "";
    if (entry === null) continue;
    if (path === itemDir || path.startsWith(`${itemDir}/`)) continue;
    const status = entry[3] ?? "";
    const submodule = entry[1] === "160000" || entry[2] === "160000";
    changed.push({
      change: CHANGES[status[0] ?? ""] ?? status,
      path,
      ...(submodule ? { submodule } : {}),
    });
  }
  return changed;
}

/**
 * What the body is built from, read from the commit the item branch is at, with the machine's
 * paths replaced (#95): here, before anything is read from the texts or cut, so that the cut
 * never leaves half a path the replacement would not know.
 */
export function bodyInput(session: ItemSession): BodyInput {
  const { repoDir, env, tip, itemDir, branch, record, relative } = session;
  const committed = (name: string): string | null => {
    const entry = fileAt(repoDir, tip, `${itemDir}/${name}`, env);
    return entry.kind === "file"
      ? relative(entry.content.toString("utf8"))
      : null;
  };
  const plan = committed("plan.md");
  if (plan === null) {
    throw new Error(`${itemDir}/plan.md is not on ${branch.branch}`);
  }
  const requirements = committed(REQUIREMENTS_FILE) ?? "";
  const phases = record.phases
    .filter((entry) => entry.commit !== null)
    .sort((a, b) => a.phase - b.phase)
    .map(
      (entry): PhaseProof => ({
        phase: entry.phase,
        title: phaseTitle(plan, entry.phase),
        commit: entry.commit as string,
        fixAttempts: entry.fixAttempts,
        path: `${itemDir}/phases/${entry.phase}.md`,
        text: committed(`phases/${entry.phase}.md`),
      }),
    );
  return {
    item: { ...session.item, title: relative(session.item.title) },
    branch: branch.branch,
    base: defaultBranch(session),
    itemDir,
    plan,
    phases,
    changed: changedPaths(session, session.loaded.commit),
    checks: session.loaded.setup.checks,
    human: checkCompleteness(requirements, plan).human,
    product: conditionsOf(plan, "agent-product"),
  };
}

function defaultBranch(session: ItemSession): string {
  return session.loaded.ref.replace(/^origin\//, "");
}

/**
 * The check of a body about to be sent (#95): where it still names the clone or the home
 * directory, as the line of the item's file it came from, or as its place in the body when no
 * such line is found. It looks at the body itself, whatever was done to the texts before.
 */
export function machinePathsInBody(
  body: CommentContent,
  input: Pick<BodyInput, "itemDir" | "plan" | "phases">,
  paths: MachinePaths,
): string[] {
  const held = (text: string) => findMachinePaths(text, paths).length > 0;
  const files = [
    { path: `${input.itemDir}/plan.md`, text: input.plan },
    ...input.phases.map(({ path, text }) => ({ path, text: text ?? "" })),
  ].map(({ path, text }) => ({
    lines: text.split("\n").map((line) => line.trim()),
    places: new Map(
      findMachinePaths(text, paths).map(({ line }, index) => [
        line,
        machinePathPlaces(path, text, paths)[index] as string,
      ]),
    ),
  }));
  const places = new Set<string>();
  const look = (text: string, where: string) => {
    if (!held(text)) return;
    const from = files.flatMap(({ lines, places: found }) =>
      [...found]
        .filter(([line]) => {
          // A line of the body is a line of the file, a part of it (a condition) or its cut start.
          const source = lines[line - 1] ?? "";
          const shown = text.trim().replace(/ …$/, "");
          return source.includes(shown) || shown.includes(source);
        })
        .map(([, place]) => place),
    );
    for (const place of from.length > 0 ? from : [`${where} holds one`]) {
      places.add(place);
    }
  };
  look(body.title, "the body's title");
  for (const [index, { name, value }] of body.fields.entries()) {
    look(`${name}: ${value}`, `the body's field ${index + 1}`);
  }
  for (const [index, { heading, lines }] of body.sections.entries()) {
    look(heading, `the heading of the body's section ${index + 1}`);
    for (const [line, text] of lines.entries()) {
      look(text, `the body's section ${index + 1}, line ${line + 1},`);
    }
  }
  return [...places];
}

/**
 * The action `pull-request`: finds the open pull request from the item branch into the default
 * branch or opens one with the body from the item's files, links it to the item, posts the "pull
 * request opened" event when it opened it, commits and pushes the record with it, then writes the
 * state comment and the metrics comment and commits and pushes their identifiers. The record holds the pull request only once it is linked, which
 * is what makes the station done: a run that failed before that finds the same pull request and
 * links it, and opens no second one.
 */
export async function openPullRequest(
  session: ItemSession,
  io: StepIo,
): Promise<undefined> {
  if (!session.entered) {
    throw new Error(
      `internal error: the pull request of item ${session.item.ref} before its take`,
    );
  }
  const { item, host, tracker } = session;
  const branch = session.branch.branch;
  const base = defaultBranch(session);
  let pull = await host.findOpenPullRequest(branch, base);
  let opened = false;
  if (pull === null) {
    const input = bodyInput(session);
    const body = pullRequestContent(input, (content) =>
      host.pullRequestBodyFits(content),
    );
    const places = machinePathsInBody(body, input, session.paths);
    if (places.length > 0) {
      throw new ActionError(
        `the pull request was not opened, because its body would name a path of this machine: ${machinePathText(places)}`,
        `Take the path out of the line named, commit the file on ${branch} and push it, or out of the item's title when that is the place named; the next run builds the body again and opens the pull request (after a change of plan.md, once the plan has been reviewed again). winch should have replaced the path itself, so report it as a fault of winch.`,
      );
    }
    pull = await host.openPullRequest({
      branch,
      base,
      title: item.title,
      body,
    });
    opened = true;
  } else {
    io.stderr(
      `${PREFIX}: ${pull.url} is already open from ${branch}; winch keeps its body as it is and links it to item ${item.ref}\n`,
    );
  }
  let event: string | null = null;
  let named = false;
  try {
    await tracker.linkPullRequest(item.ref, { url: pull.url }, (text) => {
      const found = machinePathPlaces(
        "the pull request's body",
        host.shownBody(text),
        session.paths,
      );
      if (found.length > 0) {
        named = true;
        throw new Error(
          `the body was not sent with the link, because it names a path of this machine: ${machinePathText(found)}`,
        );
      }
    });
  } catch (error) {
    throw new ActionError(
      `the pull request ${pull.url} is ${opened ? "opened" : "open"}, and it could not be linked to item ${item.ref}: ${(error as Error).message}`,
      named
        ? `Edit the body of ${pull.url} on the code host and take the path out of the line named; the next run links it and opens no other.`
        : `Repair what kept the link from being made; the next run finds ${pull.url}, links it and opens no other.`,
    );
  } finally {
    // The run that opened it posts the event, whether or not the link was made.
    if (opened) event = await postOpened(session, pull.url, io);
  }
  session.record.pullRequest = {
    id: pull.id,
    url: pull.url,
    metricsComment: null,
    openedEvent: event,
    reviewComments: [],
  };
  try {
    commitItem(
      session,
      [],
      `Record the pull request of item ${item.ref}`,
      io,
      PREFIX,
    );
  } catch (error) {
    // The stop writes the record again: without the pull request, the next run does the action
    // again and commits it, instead of going on from a record no commit holds.
    session.record.pullRequest = null;
    throw new ActionError(
      `the pull request ${pull.url} is ${opened ? "opened" : "open"} and linked, and the record that holds it could not be committed: ${(error as Error).message}`,
      `Repair what keeps winch from committing on ${branch}; the next run finds ${pull.url}, links it again, commits the record with it and opens no other.`,
    );
  }
  try {
    pushItem(session);
  } catch (error) {
    // As for the commit: the stop commits the record without the pull request, so the next run
    // in this clone does the action again and pushes it. No comment is written before origin
    // holds the record, so that a run in another clone cannot write a second one meanwhile.
    session.record.pullRequest = null;
    throw new ActionError(
      `the pull request ${pull.url} is ${opened ? "opened" : "open"} and linked, and the record that holds it did not reach origin: ${(error as Error).message}`,
      `Repair what keeps the push of ${branch} from reaching origin; the next run in this clone finds ${pull.url}, links it again, commits and pushes the record with it, writes the comments and opens no other.`,
    );
  }
  // The comments come only after origin holds the record with the pull request: an identifier
  // lost with a record that failed would make the next run write a second comment.
  const before = [
    session.record.stateComment,
    session.record.pullRequest.metricsComment,
  ];
  session.record.stateComment = await stateComment(
    session,
    pull.url,
    opened,
    io,
  );
  const comment = await metricsComment(session, pull.id, pull.url, io);
  session.record.pullRequest.metricsComment = comment;
  if (
    before[0] !== session.record.stateComment ||
    before[1] !== session.record.pullRequest.metricsComment
  ) {
    let committed = false;
    try {
      commitItem(
        session,
        [],
        `Record the comments of item ${item.ref}`,
        io,
        PREFIX,
      );
      committed = true;
      pushItem(session);
    } catch (error) {
      // A state comment whose identifier origin already holds is overwritten from there; only one
      // the action wrote anew is unknown to another clone.
      const second = [
        ...(before[1] !== session.record.pullRequest.metricsComment
          ? ["a second metrics comment"]
          : []),
        ...(before[0] !== session.record.stateComment
          ? ["a second state comment"]
          : []),
      ].join(" and ");
      io.stderr(
        `${PREFIX}: the identifiers of the comments on item ${item.ref} and on ${pull.url} did not reach origin: ${committed ? "" : "the commit failed: "}${(error as Error).message}; the record in this clone holds them. A step in another clone, whose record lacks them, would write ${second}, and ${committed ? "once it pushes, this clone's branch has diverged from origin" : "this clone's branch is behind origin"}\n`,
      );
    }
  }
  io.stdout(
    `Run: ${opened ? "opened" : "found"} the pull request ${pull.url} for item ${item.ref}\n`,
  );
  return undefined;
}

/**
 * The item's state comment, overwritten through its stored identifier, written anew when that one
 * is gone, so that it names the pull request. Never fails: what fails is said on stderr, and the
 * identifier stays as it was.
 */
async function stateComment(
  session: ItemSession,
  url: string,
  opened: boolean,
  io: StepIo,
): Promise<string | null> {
  const { item, tracker, record } = session;
  const content = stateContent({
    item,
    step: "pull-request",
    attemptId: "none: an action of winch without an agent",
    outcome: `${opened ? "opened" : "found"} ${url}`,
    branch: session.branch.branch,
    record,
    at: session.now().toISOString(),
  });
  const stored = record.stateComment;
  let failed: unknown;
  try {
    return await tracker.writeStateComment(item.ref, content, stored);
  } catch (error) {
    failed = error;
  }
  if (stored !== null && (failed as { kind?: unknown }).kind === "not-found") {
    io.stderr(
      `${PREFIX}: the state comment on item ${item.ref} (${stored}) cannot be found; winch writes a new one\n`,
    );
    try {
      return await tracker.writeStateComment(item.ref, content, null);
    } catch (error) {
      failed = error;
    }
  }
  io.stderr(
    `${PREFIX}: the state comment on item ${item.ref} was not written: ${(failed as Error).message}; the next step writes it\n`,
  );
  return stored;
}

async function postOpened(
  session: ItemSession,
  url: string,
  io: StepIo,
): Promise<string | null> {
  const { item, tracker } = session;
  try {
    return await tracker.postEvent(
      item.ref,
      openedEvent(item, url, session.branch.branch),
    );
  } catch (error) {
    io.stderr(
      `${PREFIX}: the "pull request opened" event on item ${item.ref} was not posted: ${(error as Error).message}\n`,
    );
    return null;
  }
}

/**
 * The metrics comment, from this machine's journal and the record or, on CI, from the journal
 * collected there (`metricsContent()`). Never fails: what fails is said on stderr, and the next
 * step that can read the journal writes the comment.
 */
async function metricsComment(
  session: ItemSession,
  pullId: string,
  url: string,
  io: StepIo,
): Promise<string | null> {
  let journal: ItemJournal;
  try {
    journal = await itemJournal({
      repoDir: session.repoDir,
      item: session.item.ref,
      setup: session.loaded.setup,
      place: placeFromEnv(session.env),
      env: session.env,
    });
  } catch (error) {
    io.stderr(
      `${PREFIX}: the metrics comment on ${url} is not written without the journal (${(error as Error).message}); the next step that can read it writes it\n`,
    );
    return null;
  }
  try {
    return await session.host.writeComment(
      pullId,
      metricsContent(session.item.ref, session.record.counters, journal),
      null,
    );
  } catch (error) {
    io.stderr(
      `${PREFIX}: the metrics comment on ${url} was not written: ${(error as Error).message}; the next step writes it\n`,
    );
    return null;
  }
}
