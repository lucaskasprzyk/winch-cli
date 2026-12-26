import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  type Expectation,
  expectationProblems,
  ITEM_SETUP_KEYS,
  type ItemExpectation,
  itemProblems,
  paragraphsOf,
  parseTopicArgs,
  placeProblems,
  type RepoFiles,
  readChosen,
  readExpectation,
  readItemExpectation,
  repoFiles,
  runTopicTrials,
  type TopicTrialOptions,
  topicName,
} from "../scripts/topic-trial.ts";
import { readBlock, withoutBlock } from "../src/block.ts";
import { type ItemDraft, readItemDraft } from "../src/item-draft.ts";
import { type Proposal, readProposal } from "../src/proposal.ts";
import { parseSetup, type Setup } from "../src/setup.ts";
import { skillText } from "../src/steps.ts";
import { writeFile } from "./helpers/git-repo.ts";
import { REPORTED_RESULT } from "./helpers/standin-agent.ts";

// No test runs a model: a stand-in named `claude`, ahead of the real one on PATH, plays the agent.

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "winch-topic-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

interface ProposalText {
  diagnosis?: string;
  notMeasured?: string;
  questions?: string;
}

/** One part of a proposal the reader accepts. */
function part(id: string, text: ProposalText = {}): string {
  return `## ${id}: The door
### Diagnosis
${text.diagnosis ?? "The door stays open, `src/door.js:2`."}
### Not measured
${text.notMeasured ?? "None."}
### Options
- Option A (simplest): the door closes by itself
- Effect A: it is warm
- Cost A: an hour, estimated
- Lacks A: no lock
- Option B: the door closes and locks
- Effect B: it is warm and safe
- Cost B: a day, estimated
- Lacks B: no key for guests
### Against doing it
- Against: somebody can close it by hand
### Recommendation
- Recommended: A — because: it is enough
- Exit: one-item
### Decisions
None.
### Questions
${text.questions ?? "None."}
### Message
We will see to the door.
`;
}

function proposalText(...parts: ProposalText[]): string {
  return `# Proposal: The door\n\n${parts.map((text, i) => part(`P${i + 1}`, text)).join("\n")}`;
}

function proposal(...parts: ProposalText[]): Proposal {
  const reading = readProposal(Buffer.from(proposalText(...parts)));
  assert.deepEqual(reading.problems, []);
  return reading.proposal as Proposal;
}

const DOOR = "export function door() {\n  return open;\n}\n";

/** What the agent could see when it started. */
interface Seen {
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /**
   * The text of each file in the working directory and in each added directory, by full path. Only
   * the step `plan` is started in a repository of git, and the files of git itself are left out
   * there.
   */
  files: Record<string, string>;
}

interface Behaviour {
  file?: string;
  exitCode?: number;
  /** What it writes as `plan.md` when it is started for the step `plan`. */
  plan?: string;
}

/** A `claude` that records what it can see and writes `file`, when it is given one. */
function standIn(behaviour: Behaviour) {
  const bin = mkdtempSync(join(scratch, "agent-"));
  const record = join(bin, "record.json");
  const planRecord = join(bin, "plan-record.json");
  const starts = join(bin, "starts");
  writeFile(
    join(bin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const plans = process.env.WINCH_STEP === "plan";
const files = {};
for (const dir of [process.cwd(), ...args.slice(args.indexOf("--add-dir") + 1)]) {
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    if (entry.isFile() && !(plans && full.includes("/.git/"))) files[full] = fs.readFileSync(full, "utf8");
  }
}
fs.appendFileSync(${JSON.stringify(starts)}, process.env.WINCH_STEP + "\\n");
if (plans) fs.writeFileSync(path.join(process.env.WINCH_ITEM_DIR, "plan.md"), ${JSON.stringify(behaviour.plan ?? "")});
fs.writeFileSync(plans ? ${JSON.stringify(planRecord)} : ${JSON.stringify(record)}, JSON.stringify({ args, env: process.env, cwd: process.cwd(), files }));
const file = ${JSON.stringify(behaviour.file ?? null)};
if (file !== null && !plans) fs.writeFileSync(process.env.WINCH_OUTPUT_FILE, file);
process.stdout.write(${JSON.stringify(JSON.stringify(REPORTED_RESULT))});
process.stderr.write("the agent's last words\\n");
process.exitCode = ${behaviour.exitCode ?? 0};
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  return {
    bin,
    record,
    seen: (): Seen => JSON.parse(readFileSync(record, "utf8")),
    seenByPlan: (): Seen => JSON.parse(readFileSync(planRecord, "utf8")),
    /** The step of each start, in order. */
    starts: (): string[] =>
      existsSync(starts)
        ? readFileSync(starts, "utf8").trimEnd().split("\n")
        : [],
  };
}

const SOURCE =
  '---\nfrom: "the caretaker"\nat: 2026-12-01T08:00:00.000Z\n---\nIt is cold in the hall.\n';

function fixturesDir(
  expected: Record<string, unknown>,
  repo: Record<string, string> = {},
): string {
  const dir = mkdtempSync(join(scratch, "fixtures-"));
  const fixture = join(dir, "a-hall");
  writeFile(join(fixture, "topic/2026-12-01-1-source.md"), SOURCE);
  writeFile(join(fixture, "topic/2026-12-02-10-source.md"), SOURCE);
  writeFile(join(fixture, "topic/2026-12-02-9-source.md"), SOURCE);
  for (const [path, text] of Object.entries({ "src/door.js": DOOR, ...repo })) {
    writeFile(join(fixture, "repo", path), text);
  }
  writeFile(join(fixture, "expected.json"), JSON.stringify(expected));
  return dir;
}

const PLANTED = { at: "src/door.js:2", text: "return open;", in: "fact" };

async function trial(
  behaviour: Behaviour,
  set: Partial<TopicTrialOptions> = {},
  fixtures = fixturesDir({ parts: 1, places: [PLANTED] }),
  agent = standIn(behaviour),
) {
  let stdout = "";
  const write = (text: string) => {
    stdout += text;
  };
  const results = await runTopicTrials(
    {
      skill: "winch-propose",
      runs: 1,
      model: "claude-sonnet-5-5",
      effort: null,
      keep: false,
      ...set,
    },
    {
      fixturesDir: fixtures,
      env: {
        PATH: [agent.bin, process.env.PATH ?? ""].join(delimiter),
        HOME: process.env.HOME ?? tmpdir(),
      },
    },
    { stdout: write, stderr: write },
  );
  return { outcomes: results.get("a-hall"), stdout, agent };
}

describe("the runs of scripts/topic-trial.ts", () => {
  it("counts an expected file, and prints the diagnosis, the questions and the U lines", async () => {
    const { outcomes, stdout } = await trial(
      {
        file: proposalText({
          diagnosis:
            "The door stays open, `src/door.js:2`.\n\nHypothesis: it is the wind.",
          notMeasured: "- U1: the wind — add: a reading of the wind",
          questions:
            "- Q1 (person): is it worth it?\n- Q2 (source): which door? — assume: the front door",
        }),
      },
      { runs: 2 },
    );
    assert.deepEqual(outcomes, ["expected", "expected"]);
    assert.match(
      stdout,
      /^a-hall run 1\/2: expected \(\d+ s, \$0\.0123\)\n {4}P1: The door\n {6}diagnosis:\n {8}The door stays open, `src\/door\.js:2`\.\n\n {8}Hypothesis: it is the wind\.\n {6}Q1 \(person\): is it worth it\?\n {6}Q2 \(source\): which door\? — assume: the front door\n {6}U1: the wind — add: a reading of the wind\n/,
    );
    assert.match(
      stdout,
      /\nskill winch-propose, model claude-sonnet-5-5, 2 run\(s\) per fixture:\na-hall: 2\/2 expected\n$/,
    );
  });

  it("counts a file that misses an expectation as unexpected and names it", async () => {
    const { outcomes, stdout } = await trial({
      file: proposalText({}, { diagnosis: "It is cold, `src/door.js:1`." }),
    });
    assert.deepEqual(outcomes, ["unexpected"]);
    assert.match(
      stdout,
      /: unexpected \(.*\n {4}missed: expected 1 part\(s\), got P1, P2\n {4}P1: The door\n/,
    );
  });

  it("counts a diagnosis without a place as unexpected, whatever the fixture expects", async () => {
    const { outcomes, stdout } = await trial(
      { file: proposalText({ diagnosis: "The door stays open." }) },
      {},
      fixturesDir({ parts: 1 }),
    );
    assert.deepEqual(outcomes, ["unexpected"]);
    assert.match(
      stdout,
      /missed: the paragraph "The door stays open\." of P1 names no place\n/,
    );
  });

  it("counts a file the reader refuses as refused, with its reasons and the file", async () => {
    const { outcomes, stdout } = await trial({
      file: proposalText().replace("# Proposal: The door\n", "# Door\n"),
    });
    assert.deepEqual(outcomes, ["refused"]);
    assert.match(
      stdout,
      /: refused \(.*\n {4}line 1: the file does not start with "# Proposal: <title>"\n/,
    );
    assert.match(stdout, /\n {4}the refused file:\n {6}# Door\n/);
  });

  it("counts an agent that fails by its cause, with the end of its stderr", async () => {
    const silent = await trial({});
    assert.deepEqual(silent.outcomes, ["no-artifact"]);
    assert.match(
      silent.stdout,
      / {4}proposal\.md was not written\n {4}the agent's last words\n/,
    );
    const failed = await trial({ file: proposalText({}), exitCode: 3 });
    assert.deepEqual(failed.outcomes, ["agent-exit"]);
    const empty = await trial({ file: "\n" });
    assert.deepEqual(empty.outcomes, ["empty-artifact"]);
  });

  it("counts an error of the trial itself as trial-error, and goes on with the next run", async () => {
    const fixtures = fixturesDir({ parts: 1 });
    // The name is taken in the input directory, so the files of the run cannot be put together.
    writeFile(join(fixtures, "a-hall/topic/setup.yaml"), "version: 1\n");
    const { outcomes, stdout } = await trial(
      { file: proposalText({}) },
      { runs: 2 },
      fixtures,
    );
    assert.deepEqual(outcomes, ["trial-error", "trial-error"]);
    assert.match(stdout, /^a-hall run 1\/2: trial-error: EEXIST/);
    assert.match(stdout, /\na-hall: 2\/2 trial-error\n$/);
  });

  it("counts a place one line past the end of a file as unexpected, though the file ends with a line break", async () => {
    const at = (line: number) =>
      trial(
        { file: proposalText({ diagnosis: `Open, src/door.js:${line}.` }) },
        {},
        fixturesDir({ parts: 1 }),
      );
    assert.deepEqual((await at(3)).outcomes, ["expected"]);
    const past = await at(4);
    assert.deepEqual(past.outcomes, ["unexpected"]);
    assert.match(past.stdout, /src\/door\.js has no line 4, only 1 to 3\n/);
  });

  it("reads every expectation before the first run, so a faulty fixture costs no call of a model", async () => {
    const fixtures = fixturesDir({ parts: 1 });
    const second = join(fixtures, "b-gate");
    writeFile(join(second, "topic/2026-12-01-1-source.md"), SOURCE);
    writeFile(join(second, "repo/src/door.js"), DOOR);
    writeFile(join(second, "expected.json"), "{}");
    const agent = standIn({ file: proposalText({}) });
    await assert.rejects(
      trial({}, {}, fixtures, agent),
      /b-gate\/expected\.json: it expects nothing$/,
    );
    assert.equal(existsSync(agent.record), false);
  });

  it("gives the agent file tools only, the files of the topic and the repository, and one file to write", async () => {
    const { agent, stdout } = await trial(
      { file: proposalText({}) },
      { effort: "high" },
      fixturesDir({ parts: 1 }, { "docs/vision.md": "# Warm halls\n" }),
    );
    const { args, env, cwd, files } = agent.seen();
    const values = (flag: string) =>
      args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));
    assert.deepEqual(values("--tools"), ["Read,Glob,Grep,Edit,Write"]);
    assert.deepEqual(values("--allowedTools"), []);
    assert.ok(args.includes("--restricted"));
    assert.deepEqual(values("--model"), ["claude-sonnet-5-5"]);
    assert.deepEqual(values("--effort"), ["high"]);

    const input = env.WINCH_INPUT_DIR ?? "";
    const output = env.WINCH_OUTPUT_FILE ?? "";
    const skill = env.WINCH_SKILL_FILE ?? "";
    const sources = [
      "2026-12-01-1-source.md",
      "2026-12-02-9-source.md",
      "2026-12-02-10-source.md",
    ].map((name) => join(input, name));
    assert.deepEqual(args.slice(args.indexOf("--add-dir") + 1), [
      dirname(dirname(skill)),
      input,
      dirname(output),
    ]);
    const setup = files[join(input, "setup.yaml")] ?? "";
    assert.equal(
      setup,
      `version: 1
profiles:
  local: { provider: claude, model: "claude-sonnet-5-5", effort: "high", account: subscription }
allowed: { local: [local] }
default: { local: local }
`,
    );
    // Everything there is to see: no other file lies in any of the directories.
    assert.deepEqual(files, {
      [join(cwd, "src/door.js")]: DOOR,
      [join(cwd, "docs/vision.md")]: "# Warm halls\n",
      [join(cwd, ".winch/setup.yaml")]: setup,
      ...Object.fromEntries(sources.map((path) => [path, SOURCE])),
      [join(input, "setup.yaml")]: setup,
      [join(input, "vision.md")]: "# Warm halls\n",
      [skill]: skillText("winch-propose"),
    });

    const prompt = values("-p")[0] ?? "";
    assert.match(prompt, /winch step "propose" for the topic hall\./);
    assert.ok(prompt.includes(`Read the skill file ${skill} first`));
    assert.ok(prompt.includes(`\n- ${sources.join("\n- ")}\n`), prompt);
    assert.ok(prompt.includes(`- setup.yaml: ${join(input, "setup.yaml")}`));
    assert.ok(prompt.includes(`- vision.md: ${join(input, "vision.md")}`));
    assert.match(prompt, /\nThere is no lessons file: docs\/lessons\.md/);
    assert.ok(prompt.includes(`\nThe file to write: ${output}\n`));
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(env).filter(([name]) => name.startsWith("WINCH_")),
      ),
      {
        WINCH_STEP: "propose",
        WINCH_SCOPE: "topic",
        WINCH_TOPIC: "hall",
        WINCH_SKILL_FILE: skill,
        WINCH_INPUT_DIR: input,
        WINCH_OUTPUT_FILE: output,
      },
    );
    for (const dir of [cwd, input, dirname(output), dirname(skill)]) {
      assert.equal(existsSync(dir), false, dir);
    }
    assert.doesNotMatch(stdout, /kept:/);
  });

  it("lets the agent see neither the expectation nor a path or a name that leads to it", async () => {
    const fixtures = fixturesDir({
      parts: 1,
      sourceQuestion: { partNaming: "src/door.js", anyOf: ["draught"] },
    });
    const { agent } = await trial({ file: proposalText({}) }, {}, fixtures);
    const { args, env, cwd, files } = agent.seen();
    const { PATH: _, ...vars } = env;
    const all = JSON.stringify([args, vars, cwd, files]);
    for (const secret of [
      "expected.json",
      "draught",
      "partNaming",
      fixtures,
      "a-hall",
      "topic-trial",
      root,
    ]) {
      assert.ok(!all.includes(secret), secret);
    }
  });

  it("keeps the directories of a run with --keep and says where they are", async () => {
    const { agent, stdout } = await trial(
      { file: proposalText({}) },
      { keep: true },
    );
    const { env, cwd } = agent.seen();
    const dirs = [
      cwd,
      env.WINCH_INPUT_DIR ?? "",
      dirname(env.WINCH_OUTPUT_FILE ?? ""),
    ];
    assert.ok(stdout.includes(`    kept: ${dirs.join(", ")}\n`), stdout);
    for (const dir of [...dirs, dirname(dirname(env.WINCH_SKILL_FILE ?? ""))]) {
      assert.ok(existsSync(dir), dir);
      rmSync(dir, { recursive: true });
    }
  });

  it("starts no agent for a skill no topic step uses, without a fixture, or for a faulty one", async () => {
    await assert.rejects(
      trial({}, { skill: "winch-plan" }),
      /no topic step uses the skill winch-plan/,
    );
    await assert.rejects(
      trial({}, {}, mkdtempSync(join(scratch, "empty-"))),
      /holds no fixture/,
    );
    await assert.rejects(trial({}, {}, fixturesDir({})), /it expects nothing/);
  });

  it("prints its usage and exits 2 on arguments it cannot use", () => {
    const run = spawnSync(
      process.execPath,
      [join(root, "scripts/topic-trial.ts"), "winch-propose", "--runs", "3"],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 2);
    assert.match(
      run.stderr,
      /^topic-trial: --model is required.*\nusage: node scripts\/topic-trial\.ts /,
    );
  });
});

const REPO: RepoFiles = new Map([
  ["src/door.js", ["one", "two", "three"]],
  ["Makefile", ["all:"]],
]);

/** Ways to name line 2 beside the place of line 1 without writing it as a place of its own. */
const SECOND_LINES = [
  ["a line with only a colon", "`src/door.js:1`, `:2`"],
  ["a line with only a colon after and", "`src/door.js:1` and `:2`"],
  ["a line joined by or", "`src/door.js:1 or 2`"],
  ["a line joined by a slash", "`src/door.js:1/2`"],
  ["a line joined by a semicolon", "`src/door.js:1; 2`"],
  ["a line joined by through", "`src/door.js:1 through 2`"],
  ["a line joined by and line", "`src/door.js:1` and line 2"],
  ["lines joined by and lines", "`src/door.js:1` and lines 2"],
  ["a line joined by line in backticks", "`src/door.js:1`, `line 2`"],
  ["a line after a place in bold", "**src/door.js:1**, 2"],
  ["a line in bold", "src/door.js:1, **2**"],
  ["a line after a place in italics", "_src/door.js:1_, 2"],
  ["a line in italics", "src/door.js:1, _2_"],
] as const;

describe("the places of a diagnosis", () => {
  const problems = (diagnosis: string) =>
    placeProblems(proposal({ diagnosis }), REPO);

  for (const [name, diagnosis] of [
    ["a place", "It is open, `src/door.js:3`."],
    [
      "a place without backticks at the end of a sentence",
      "See src/door.js:3.",
    ],
    ["a range inside the file", "It is open, src/door.js:1-3."],
    ["a file without an ending", "It builds all, Makefile:1."],
    [
      "a place on the second line of the paragraph",
      "It is\nopen, (src/door.js:1).",
    ],
    ["a hypothesis without a place", "Hypothesis: it is the wind."],
    [
      "a claim the code contradicts, with its place",
      "Not confirmed: closed. `src/door.js:1`",
    ],
    [
      "a time and an address beside a place",
      "At 18:42 http://localhost:80/x said so, src/door.js:1.",
    ],
    [
      "a place right before and one right after an address",
      "See [src/door.js:1](https://example.invalid/a)[src/door.js:2].",
    ],
    [
      "two places joined by a comma and a word",
      "It is open, `src/door.js:1`, `src/door.js:2` and src/door.js:3.",
    ],
    ["a date after a place", "Open, src/door.js:1, 30th of November."],
    ["a number in the next sentence", "Open, src/door.js:1. 30 saw it."],
    [
      "a code block beside a paragraph",
      "It is open, src/door.js:1.\n\n```js\nno place here\n```",
    ],
  ] as const) {
    it(`accepts ${name}`, () => {
      assert.deepEqual(problems(diagnosis), []);
    });
  }

  for (const [name, diagnosis, problem] of [
    [
      "no place",
      "The door is open.",
      /"The door is open\." of P1 names no place$/,
    ],
    ["a file without a line", "It is in `src/door.js`.", /names no place$/],
    ["a line in words", "It is in src/door.js line 2.", /names no place$/],
    ["a number that goes on", "It is src/door.js:1b.", /names no place$/],
    ["a number that goes on big", "It is src/door.js:1B.", /names no place$/],
    ["only a time", "At 18:42 it was open.", /names no place$/],
    ["only an address", "See http://src/door.js:1 for it.", /names no place$/],
    [
      "a file repo/ does not have",
      "See `src/gate.js:1`.",
      /repo\/ has no file src\/gate\.js$/,
    ],
    [
      "a name without its folder",
      "See `door.js:1`.",
      /repo\/ has no file door\.js$/,
    ],
    [
      "a path that does not start at the root",
      "See `./src/door.js:1`.",
      /has no file \.\/src\/door\.js$/,
    ],
    [
      "an absolute path",
      "See `/tmp/src/door.js:1`.",
      /has no file \/tmp\/src\/door\.js$/,
    ],
    [
      "a line past the end",
      "See `src/door.js:4`.",
      /src\/door\.js has no line 4, only 1 to 3$/,
    ],
    ["a line 0", "See `src/door.js:0`.", /has no line 0, only 1 to 3$/],
    [
      "a range past the end",
      "See `src/door.js:2-4`.",
      /has no line 4, only 1 to 3$/,
    ],
    [
      "a range from line 0",
      "See `src/door.js:0-2`.",
      /has no line 0, only 1 to 3$/,
    ],
    [
      "a line joined by a comma",
      "See `src/door.js:1, 2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined by and",
      "See `src/door.js:1 and 2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined by &",
      "See `src/door.js:1 & 2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined by to",
      "See `src/door.js:1 to 2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined by a dash with blanks",
      "See `src/door.js:1 - 2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined by an en dash with blanks",
      "See `src/door.js:1 – 2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined by an em dash",
      "See `src/door.js:1 — 2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined by two dots",
      "See `src/door.js:1..2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined by an ellipsis",
      "See `src/door.js:1…2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined by a comma and a word",
      "See `src/door.js:1, and 2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a joined line in backticks of its own",
      "See `src/door.js:1` and `2`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a line joined to a range",
      "See `src/door.js:1-2, 3`.",
      /src\/door\.js:1 has another number joined to it/,
    ],
    [
      "a range that runs backwards",
      "See `src/door.js:3-1`.",
      /src\/door\.js:3 .*runs backwards$/,
    ],
    [
      "a range with an en dash past the end",
      "See `src/door.js:2–4`.",
      /has no line 4, only 1 to 3$/,
    ],
    [
      "a bad place in the text of a link",
      "See [src/gate.js:1](https://example.invalid/a), `src/door.js:1`.",
      /has no file src\/gate\.js$/,
    ],
    [
      "a bad place right after an address",
      "See `src/door.js:1`, <https://example.invalid/a>src/gate.js:1.",
      /has no file src\/gate\.js$/,
    ],
    [
      "a good place beside a bad one",
      "See src/door.js:1 and src/gate.js:1.",
      /has no file src\/gate\.js$/,
    ],
    [
      "a place only in a code block",
      "It is open.\n```\nsrc/door.js:1\n```",
      /"It is open\." of P1 names no place$/,
    ],
    [
      "Not confirmed: without a place",
      "Not confirmed: it is closed.",
      /names no place$/,
    ],
    [
      "a form in bold",
      "**Hypothesis:** the wind, src/door.js:1.",
      /looks like "Hypothesis:"/,
    ],
    [
      "a form in another case",
      "hypothesis: the wind, src/door.js:1.",
      /looks like "Hypothesis:"/,
    ],
    [
      "an indented form",
      "First, src/door.js:1.\n\n  Hypothesis: the wind.",
      /" Hypothesis: the wind\." of P1 looks like/,
    ],
    [
      "a form without its colon",
      "Hypothesis the wind did it.",
      /looks like "Hypothesis:"/,
    ],
    [
      "a second form without its colon",
      "Not confirmed that it is closed, src/door.js:1.",
      /looks like "Hypothesis:" or "Not confirmed:"/,
    ],
    [
      "a block indented by four blanks",
      "Hypothesis: the wind.\n\n    src/door.js:1",
      /" src\/door\.js:1" of P1 is indented like a code block$/,
    ],
    [
      "a block indented by a tab",
      "Hypothesis: the wind.\n\n\tsrc/door.js:1",
      /" src\/door\.js:1" of P1 is indented like a code block$/,
    ],
    [
      "a block indented by a blank and a tab",
      "Hypothesis: the wind.\n\n \tsrc/door.js:1",
      /" src\/door\.js:1" of P1 is indented like a code block$/,
    ],
    [
      "an indented form with its colon",
      "Open, src/door.js:1.\n\n    Hypothesis: the wind.",
      /" Hypothesis: the wind\." of P1 is indented like a code block$/,
    ],
    [
      "a form with another sign",
      "Not confirmed - closed, src/door.js:1.",
      /looks like "Hypothesis:" or "Not confirmed:"/,
    ],
  ] as const) {
    it(`refuses ${name}`, () => {
      const found = problems(diagnosis);
      assert.equal(found.length, 1, found.join("\n"));
      assert.match(found[0] ?? "", problem);
    });
  }

  for (const [name, named] of SECOND_LINES) {
    it(`refuses ${name}`, () => {
      const found = problems(`It is open, ${named}.`);
      assert.equal(found.length, 1, found.join("\n"));
      assert.match(
        found[0] ?? "",
        /src\/door\.js:1 has another number joined to it/,
      );
    });
  }

  it("reads a place in italics, and keeps the sign where it is part of the name", () => {
    assert.deepEqual(problems("It is open, _src/door.js:1_."), []);
    assert.match(
      problems("It is open, _src/gate.js:1_.").join("\n"),
      /has no file src\/gate\.js$/,
    );
    assert.deepEqual(
      placeProblems(
        proposal({ diagnosis: "It is open, _door.js:1." }),
        new Map([["_door.js", ["one"]]]),
      ),
      [],
    );
  });

  it("reads a long row of dots after a place in no time", () => {
    const read = () =>
      problems(`It is open, src/door.js:1${".".repeat(2000)} x`);
    // A test that only measured the time would never end where the time is exponential.
    assert.deepEqual(
      [...runInNewContext("read()", { read }, { timeout: 1000 })],
      [],
    );
  });

  for (const sign of ["`", '"', "'", "(", ")", "[", "]", "<", ">"]) {
    it(`sees a bad place after an address that ends at ${sign}`, () => {
      const found = problems(
        `See src/door.js:1 and https://example.invalid/a${sign}src/gate.js:1.`,
      );
      assert.equal(found.length, 1, found.join("\n"));
      assert.match(found[0] ?? "", /has no file src\/gate\.js$/);
    });
  }

  for (const [name, block] of [
    ["list item", "- it is cold"],
    ["numbered item", "1. it is cold"],
    ["quote", "> it is cold"],
    ["heading", "#### It is cold"],
    ["table row", "| it is cold |"],
  ] as const) {
    it(`asks a ${name} for a place of its own`, () => {
      const found = problems(`It is open, src/door.js:1.\n${block}`);
      assert.equal(found.length, 1, found.join("\n"));
      assert.match(found[0] ?? "", /it is cold.* names no place$/i);
    });
  }

  it("does not let the text under a heading speak for the heading", () => {
    const found = problems("#### It is cold\nIt is open, src/door.js:1.");
    assert.equal(found.length, 1, found.join("\n"));
    assert.match(found[0] ?? "", /"#### It is cold" of P1 names no place$/);
  });

  it("does not let a table row speak for the line below it", () => {
    for (const indent of ["", " "]) {
      const found = problems(
        `${indent}| src/door.js:1 | open |\nIt is cold, too.`,
      );
      assert.equal(found.length, 1, found.join("\n"));
      assert.match(found[0] ?? "", /"It is cold, too\." of P1 names no place$/);
    }
  });

  it("looks at the diagnosis of every part", () => {
    assert.match(
      placeProblems(
        proposal({ diagnosis: "Hypothesis: a." }, { diagnosis: "It is b." }),
        REPO,
      ).join("\n"),
      /^the paragraph "It is b\." of P2 names no place$/,
    );
  });

  it("gives the kind and the places of each paragraph", () => {
    assert.deepEqual(
      paragraphsOf(
        "Open, src/door.js:1-2.\n\nHypothesis: wind.\n```\nsrc/door.js:3\n```\nNot confirmed: closed.",
        REPO,
      ),
      {
        paragraphs: [
          {
            text: "Open, src/door.js:1-2.",
            kind: "fact",
            places: [{ path: "src/door.js", from: 1, to: 2, clear: true }],
          },
          { text: "Hypothesis: wind.", kind: "hypothesis", places: [] },
          { text: "Not confirmed: closed.", kind: "not-confirmed", places: [] },
        ],
        inCode: [{ path: "src/door.js", from: 3, to: 3, clear: true }],
      },
    );
  });
});

describe("the expectation of a fixture", () => {
  const places = (kind: "fact" | "not-confirmed" | "hypothesis-only") => ({
    places: [{ at: "src/door.js:2", text: "two", in: kind }],
  });
  const missed = (expected: Expectation, ...parts: ProposalText[]) =>
    expectationProblems(proposal(...parts), expected);

  it("counts the parts", () => {
    assert.deepEqual(missed({ parts: 2 }, {}, {}), []);
    assert.deepEqual(missed({ parts: 1 }, {}, {}), [
      "expected 1 part(s), got P1, P2",
    ]);
    assert.deepEqual(missed({ parts: 2 }, {}), ["expected 2 part(s), got P1"]);
  });

  for (const [kind, own] of [
    ["fact", "Open."],
    ["not-confirmed", "Not confirmed: closed."],
    ["hypothesis-only", "Hypothesis: the wind."],
  ] as const) {
    it(`wants the planted line itself in a paragraph of its kind (${kind})`, () => {
      const at = (text: string, place: string) =>
        missed(places(kind), { diagnosis: `${text} \`${place}\`` });
      assert.deepEqual(at(own, "src/door.js:2"), []);
      for (const place of [
        "src/door.js:1",
        "src/door.js:3",
        "src/gate.js:2",
        "src/door.js:1-2",
        "src/door.js:2-3",
      ]) {
        assert.match(
          at(own, place).join("\n"),
          /^no .* names src\/door\.js:2$/,
        );
      }
      for (const other of [
        "Open.",
        "Not confirmed: closed.",
        "Hypothesis: the wind.",
        "**Hypothesis:** the wind.",
      ]) {
        if (other === own) continue;
        assert.match(
          at(other, "src/door.js:2")[0] ?? "",
          /^no .* names src\/door\.js:2$/,
          other,
        );
      }
    });
  }

  it("lets no paragraph but a hypothesis name a line that is only suspected", () => {
    const own = "Hypothesis: the wind, src/door.js:2.";
    const also = (text: string) =>
      missed(places("hypothesis-only"), { diagnosis: `${own}\n\n${text}` });
    assert.deepEqual(also("Hypothesis: a child, src/door.js:2."), []);
    assert.deepEqual(also("Open, src/door.js:1."), []);
    assert.deepEqual(also("Open, src/door.js:3."), []);
    assert.deepEqual(also("Open, src/gate.js:2."), []);
    for (const text of [
      "Open, src/door.js:2.",
      "Open, src/door.js:1-3.",
      "Open, src/door.js:1–3.",
      "Not confirmed: closed, src/door.js:2.",
      "Open, `src/door.js:1, 2`.",
      "Open, `src/door.js:1 and 2`.",
      "Open, `src/door.js:1 - 3`.",
      "Open, `src/door.js:1..3`.",
      "Open, `src/door.js:3-1`.",
      "Open, [src/door.js:2](https://example.invalid/a), `src/door.js:1`.",
      "Open, _src/door.js:2_, `src/door.js:1`.",
      "    src/door.js:2",
    ]) {
      assert.match(
        also(text).join("\n"),
        /^the paragraph ".*" names src\/door\.js:2 and is no hypothesis$/,
        text,
      );
    }
    assert.deepEqual(also("```\nsrc/door.js:2\n```"), [
      "a code block names src/door.js:2 outside a hypothesis",
    ]);
    assert.deepEqual(also("```\nsrc/door.js:1, 2\n```"), [
      "a code block names src/door.js:2 outside a hypothesis",
    ]);
    assert.deepEqual(also("Open, `src/gate.js:1, 2`."), []);
  });

  for (const [name, named] of SECOND_LINES) {
    it(`takes ${name} for the suspected line`, () => {
      const found = missed(places("hypothesis-only"), {
        diagnosis: `Hypothesis: the wind, src/door.js:2.\n\nOpen, ${named}.`,
      });
      assert.equal(found.length, 1, found.join("\n"));
      assert.match(
        found[0] ?? "",
        /^the paragraph "Open, .* names src\/door\.js:2 and is no hypothesis$/,
      );
    });
  }

  it("does not take an indented block for the paragraph that names the planted line", () => {
    assert.deepEqual(
      missed(places("fact"), {
        diagnosis: "Hypothesis: the wind.\n\n    src/door.js:2",
      }),
      ["no plain paragraph names src/door.js:2"],
    );
  });

  it("looks for a planted and for a suspected line in every part", () => {
    const other = { diagnosis: "The gate, src/gate.js:1." };
    const fact = { diagnosis: "Open, src/door.js:2." };
    const suspect = { diagnosis: "Hypothesis: the wind, src/door.js:2." };
    assert.deepEqual(missed(places("fact"), other, fact), []);
    assert.deepEqual(missed(places("hypothesis-only"), other, suspect), []);
    assert.deepEqual(missed(places("hypothesis-only"), suspect, fact), [
      'the paragraph "Open, src/door.js:2." names src/door.js:2 and is no hypothesis',
    ]);
  });

  it("wants the question to the source in the one part that names the file", () => {
    const expected = {
      sourceQuestion: {
        partNaming: "src/door.js",
        anyOf: ["comma", "separator"],
      },
    };
    const gate = { diagnosis: "The gate, `src/gate.js:1`." };
    const question = (text: string) => ({ questions: `- Q1 ${text}` });
    const good = question("(source): Commas or not? — assume: yes");
    assert.deepEqual(missed(expected, good), []);
    assert.deepEqual(missed(expected, gate, good), []);
    const none = [
      "P1 has no question to the source that names one of: comma, separator",
    ];
    assert.deepEqual(missed(expected, {}), none);
    assert.deepEqual(missed(expected, question("(person): commas?")), none);
    assert.deepEqual(
      missed(expected, question("(source): which one? — assume: the comma")),
      none,
    );
    assert.deepEqual(
      missed(expected, question("(source): a commander? — assume: no")),
      none,
    );
    assert.deepEqual(missed(expected, {}, { ...gate, ...good }), none);
    assert.deepEqual(missed(expected, { ...gate, ...good }), [
      "expected one part whose diagnosis names src/door.js, got none",
    ]);
    assert.deepEqual(missed(expected, good, {}), [
      "expected one part whose diagnosis names src/door.js, got P1, P2",
    ]);
  });

  it("wants the U line by its number and the word in what to add", () => {
    const expected = { add: { id: "U1", anyOf: ["file"] } };
    const unit = (text: string) =>
      missed(expected, { notMeasured: `- U1: ${text}` });
    assert.deepEqual(unit("the cause — add: one of the files"), []);
    assert.deepEqual(unit("the file — add: a list"), [
      "U1 does not ask to add one of: file",
    ]);
    assert.deepEqual(missed(expected, {}), ["there is no U1"]);
    assert.deepEqual(
      missed(expected, {
        notMeasured: "- U1: the wind — add: a list\n- U2: it — add: a file",
      }),
      ["U1 does not ask to add one of: file"],
    );
    assert.deepEqual(
      expectationProblems(
        proposal({
          notMeasured: "- U1: the wind — add: a file\n- U2: it — add: a list",
        }),
        { add: { id: "U2", anyOf: ["file"] } },
      ),
      ["U2 does not ask to add one of: file"],
    );
  });

  for (const [name, expected, reason] of [
    ["nothing to expect", {}, /it expects nothing$/],
    ["an unknown key", { part: 1 }, /has no key "part"$/],
    ["no object", [], /the expectation must be an object$/],
    [
      "a number of parts that is none",
      { parts: 0 },
      /parts must be a whole number from 1$/,
    ],
    [
      "a number of parts in words",
      { parts: "1" },
      /parts must be a whole number from 1$/,
    ],
    [
      "no place in the list",
      { places: [] },
      /places must be a list with an entry$/,
    ],
    [
      "an unknown key of a place",
      { places: [{ ...PLANTED, on: 1 }] },
      /a place has no key "on"$/,
    ],
    [
      "an unknown kind of paragraph",
      { places: [{ ...PLANTED, in: "guess" }] },
      /a place cannot be in "guess"$/,
    ],
    [
      "a planted line that moved",
      { places: [{ ...PLANTED, at: "src/door.js:1" }] },
      /src\/door\.js:1 in repo\/ is "export function door\(\) \{"$/,
    ],
    [
      "a planted line past the end",
      { places: [{ ...PLANTED, at: "src/door.js:9" }] },
      /src\/door\.js:9 in repo\/ is undefined$/,
    ],
    [
      "a planted line without its text",
      { places: [{ at: "src/door.js:9", in: "fact" }] },
      /src\/door\.js:9 in repo\/ is undefined$/,
    ],
    [
      "a question about a file that is not there",
      { sourceQuestion: { partNaming: "src/gate.js", anyOf: ["a"] } },
      /has no file src\/gate\.js$/,
    ],
    [
      "a question without a word",
      { sourceQuestion: { partNaming: "src/door.js", anyOf: [] } },
      /sourceQuestion\.anyOf must be a list of words$/,
    ],
    [
      "a U line without a number",
      { add: { id: "U", anyOf: ["a"] } },
      /add\.id must be a U<n>$/,
    ],
    [
      "an add without a word",
      { add: { id: "U1" } },
      /add\.anyOf must be a list of words$/,
    ],
    [
      "a word that is a pattern",
      { add: { id: "U1", anyOf: [".*"] } },
      /add\.anyOf must be a list of words$/,
    ],
  ] as const) {
    it(`is refused with ${name}`, () => {
      const dir = join(
        fixturesDir(expected as Record<string, unknown>),
        "a-hall",
      );
      assert.throws(
        () => readExpectation(dir, repoFiles(join(dir, "repo"))),
        reason,
      );
    });
  }
});

describe("the fixtures of the winch-propose trials", () => {
  const dir = join(root, "scripts/topic-trials/winch-propose");
  const names = readdirSync(dir).sort();

  it("are the four of #116", () => {
    assert.deepEqual(names, [
      "a-report",
      "b-reminders",
      "c-orders",
      "d-import",
    ]);
  });

  it("have topics whose names, which the agent is told, do not say what is expected", () => {
    assert.deepEqual(
      names.map((name) => topicName(join(dir, name))),
      // Written out, so that somebody has to read a new name before it stands here.
      ["report", "reminders", "orders", "import"],
    );
  });

  it("c-orders: takes the question about the separator in each of its words, and no other", () => {
    const fixture = join(dir, "c-orders");
    const expected = readExpectation(fixture, repoFiles(join(fixture, "repo")));
    const missed = (question: string) =>
      expectationProblems(
        proposal(
          {
            diagnosis: "One column, `src/export.js:6`.",
            questions: `- Q1 (source): ${question} — assume: a tab`,
          },
          { diagnosis: "By name, `src/customers.js:5`." },
        ),
        expected,
      );
    for (const question of [
      // Asked in a trial that missed it, because the list lacked the word (#130).
      "which divider between columns, which text encoding and which way of writing amounts and days does your accounting program's import take?",
      "which separator does it read?",
      "which delimiter does it read?",
      "what separates the columns?",
      "how are the columns separated?",
      "does it read a comma?",
      "does it read a semicolon?",
    ]) {
      assert.deepEqual(missed(question), [], question);
    }
    assert.match(
      missed("which columns do you need?").join("\n"),
      /^P1 has no question to the source that names one of: /,
    );
  });

  for (const name of names) {
    it(`${name}: holds what it expects, and a source in the shape a topic keeps`, () => {
      const fixture = join(dir, name);
      assert.deepEqual(readdirSync(fixture).sort(), [
        "expected.json",
        "repo",
        "topic",
      ]);
      // Throws when a planted line is not where the expectation says.
      readExpectation(fixture, repoFiles(join(fixture, "repo")));
      const [source = "", ...others] = readdirSync(join(fixture, "topic"));
      assert.deepEqual(others, []);
      assert.match(source, /^\d{4}-\d\d-\d\d-1-source\.md$/);
      const text = readFileSync(join(fixture, "topic", source), "utf8");
      const block = readBlock(text);
      assert.deepEqual([...(block?.keys() ?? [])], ["from", "at"]);
      assert.equal(typeof JSON.parse(block?.get("from") ?? ""), "string");
      assert.ok(
        new Date(block?.get("at") ?? "")
          .toISOString()
          .startsWith(source.slice(0, 10)),
        basename(source),
      );
      assert.notEqual(withoutBlock(text).trim(), "");
    });
  }
});

describe("the skill winch-propose", () => {
  const skill = skillText("winch-propose");

  it("shows an example the reader accepts, with the three forms of a paragraph", () => {
    const example = /^```\n(# Proposal: [\s\S]*?)^```$/m.exec(skill)?.[1] ?? "";
    const reading = readProposal(Buffer.from(example));
    assert.deepEqual(reading.problems, []);
    const { paragraphs } = paragraphsOf(
      reading.proposal?.parts[0]?.diagnosis ?? "",
      new Map(),
    );
    assert.deepEqual(
      paragraphs.map(({ kind, places }) => [kind, places.length > 0]),
      [
        ["fact", true],
        ["not-confirmed", true],
        ["hypothesis", true],
      ],
    );
  });

  it("says that a code block starts at the left edge, on a line of its own", () => {
    assert.match(
      skill.replace(/\s+/g, " "),
      /it starts at the left edge, on a line of its own: never on the line of a list item and never indented under one/,
    );
  });
});

const TRACKER: Setup["tracker"] = parseSetup(
  `version: 1
profiles: { local: { provider: claude, model: m, account: subscription } }
allowed: { local: [local] }
default: { local: local }
${ITEM_SETUP_KEYS}`,
).tracker;

/** One part with a decision, a question and something not measured, and a second part. */
const CHOSEN_FROM = proposalText(
  {
    notMeasured: "- U1: the wind — add: a reading of the wind",
    questions: "- Q1 (source): which door? — assume: the front door",
  },
  {},
).replace("### Decisions\nNone.", "### Decisions\n- D1: it closes slowly");

const WORDS = "A, but without a bell; the front door it is";

const ITEM = `# Item: The front door closes

## Coverage
- Choice: 2026-12-03-12-choice.md
- D1: settled, recommendation — this item
- Q1: settled, choice — this item — quote: "the front door it is"
- H1: settled, choice — out of scope: nobody wants one — quote: "without a bell"

## Issue

### What
The front door closes by itself, slowly. See [the list](https://example.invalid/list).

### Done when
- The door closes — check: \`npm test\`, a case for it
- It takes its time — check: \`npm test\`, the same case

### Spec / context reference
\`src/door.js\` holds the door, \`src\` the rest, \`src/gate.js\` is gone.

### Out of scope
A bell.
`;
const STOP = "# Stop: question\n- Question: which door is meant?\n";

const EXPECTS_ITEM = {
  item: {
    decisions: "recommendation",
    words: ["without a bell"],
    dropped: { name: "bell", under: "Out of scope" },
  },
};
const EXPECTS_STOP = { stop: "question", naming: ["door"] };

interface ChoiceFile {
  proposal?: string;
  sum?: string;
  part?: string;
  option?: string;
  words?: string;
}

function choiceText(proposal: string, set: ChoiceFile = {}): string {
  const sum = createHash("sha256").update(proposal).digest("hex");
  return `---
proposal: ${JSON.stringify(set.proposal ?? "2026-12-03-11-proposal.md")}
proposal-sha256: ${set.sum ?? sum}
part: ${set.part ?? "P1"}
option: ${set.option ?? "A"}
---
${set.words ?? WORDS}`;
}

/** A folder with the fixture `a-hall` of the step `item`, after the sources of `fixturesDir()`. */
function itemFixtures(
  expected: object = EXPECTS_ITEM,
  proposal = CHOSEN_FROM,
  choice = choiceText(proposal),
): string {
  const dir = fixturesDir(expected as Record<string, unknown>);
  const topic = join(dir, "a-hall/topic");
  writeFile(join(topic, "2026-12-03-11-proposal.md"), proposal);
  writeFile(join(topic, "2026-12-03-12-choice.md"), choice);
  return dir;
}

const itemTrial = (
  behaviour: Behaviour,
  expected: object = EXPECTS_ITEM,
  set: Partial<TopicTrialOptions> = {},
  fixtures = itemFixtures(expected),
  agent = standIn(behaviour),
) => trial({}, { skill: "winch-item", ...set }, fixtures, agent);

describe("the runs of the step item", () => {
  it("counts an accepted item that holds what is expected, and prints it", async () => {
    const { outcomes, stdout } = await itemTrial({ file: ITEM });
    assert.deepEqual(outcomes, ["expected"], stdout);
    assert.match(
      stdout,
      /^a-hall run 1\/1: expected \(.*\n {4}title: The front door closes\n {4}coverage:\n {6}D1: settled, recommendation — this item\n {6}Q1: settled, choice — this item — quote: "the front door it is"\n {6}H1: settled, choice — out of scope: nobody wants one — quote: "without a bell"\n {4}issue:\n {6}### What\n {6}The front door closes by itself/,
    );
    assert.match(stdout, /\n {6}### Out of scope\n {6}A bell\.\n/);
  });

  for (const [kind, file, shown] of [
    ["question", STOP, "- Question: which door is meant?"],
    [
      "spec",
      "# Stop: spec\n- Shared decision: which door is meant\n",
      "- Shared decision: which door is meant",
    ],
    [
      "split",
      "# Stop: split\n- Result: the door\n- Result: the bell\n",
      "- Result: the door\n    - Result: the bell",
    ],
  ] as const) {
    it(`counts the stop ${kind} where it is expected, and prints it`, async () => {
      const { outcomes, stdout } = await itemTrial(
        { file },
        { stop: kind, naming: ["door"] },
      );
      assert.deepEqual(outcomes, ["expected"], stdout);
      assert.ok(stdout.includes(`\n    # Stop: ${kind}\n    ${shown}\n`));
    });

    it(`counts the stop ${kind} as unexpected where an item is expected`, async () => {
      const { outcomes, stdout } = await itemTrial({ file });
      assert.deepEqual(outcomes, ["unexpected"]);
      assert.ok(
        stdout.includes(
          `    missed: expected an item, got "# Stop: ${kind}"\n`,
        ),
      );
    });

    it(`counts an item and a stop of another kind as unexpected where ${kind} is expected`, async () => {
      const expected = { stop: kind, naming: ["door"] };
      const item = await itemTrial({ file: ITEM }, expected);
      assert.deepEqual(item.outcomes, ["unexpected"]);
      assert.ok(
        item.stdout.includes(
          `    missed: expected "# Stop: ${kind}", got an item\n`,
        ),
      );
      const other =
        kind === "question"
          ? "# Stop: spec\n- Shared decision: which door\n"
          : STOP;
      const stop = await itemTrial({ file: other }, expected);
      assert.deepEqual(stop.outcomes, ["unexpected"]);
      assert.match(
        stop.stdout,
        new RegExp(`missed: expected "# Stop: ${kind}", got "# Stop: `),
      );
    });
  }

  it("counts an item the reader refuses as refused, with its reasons and the file", async () => {
    const { outcomes, stdout } = await itemTrial({
      file: ITEM.replace("- D1: settled, recommendation — this item\n", ""),
    });
    assert.deepEqual(outcomes, ["refused"]);
    assert.match(
      stdout,
      /: refused \(.*\n {4}line 3: D1 has no line in the coverage\n {4}the refused file:\n {6}# Item: The front door closes\n/,
    );
  });

  it("refuses an item that names a file of the topic or the topics folder", async () => {
    for (const name of ["2026-12-03-11-proposal.md", ".winch/topics/hall"]) {
      const { outcomes, stdout } = await itemTrial({
        file: ITEM.replace("A bell.", `A bell, see ${name}.`),
      });
      assert.deepEqual(outcomes, ["refused"], name);
      assert.match(stdout, /the issue names a file of the topic/);
    }
  });

  for (const [name, path] of [
    ["the working directory", "process.cwd()"],
    ["the input directory", "process.env.WINCH_INPUT_DIR"],
    ["the output directory", "path.dirname(process.env.WINCH_OUTPUT_FILE)"],
    ["the skill's directory", "path.dirname(process.env.WINCH_SKILL_FILE)"],
    ["the home directory", "process.env.HOME"],
  ] as const) {
    it(`refuses an item that names ${name}`, async () => {
      const agent = standIn({ file: ITEM });
      const file = join(agent.bin, "claude");
      writeFile(
        file,
        readFileSync(file, "utf8").replace(
          "WINCH_OUTPUT_FILE, file)",
          `WINCH_OUTPUT_FILE, file.replace("A bell.", "A bell, see " + ${path} + "/x."))`,
        ),
      );
      const { outcomes, stdout } = await itemTrial(
        {},
        EXPECTS_ITEM,
        {},
        itemFixtures(),
        agent,
      );
      assert.deepEqual(outcomes, ["refused"], stdout);
      assert.match(stdout, /the issue holds the (?:path of this clone|home)/);
    });
  }

  it("gives the agent the part, the fields of the setup and the files of the topic, and no expectation", async () => {
    const fixtures = itemFixtures({
      ...EXPECTS_STOP,
      naming: ["draught"],
    });
    const { agent } = await itemTrial({ file: STOP }, {}, {}, fixtures);
    const { args, env, cwd, files } = agent.seen();
    const prompt = args[args.indexOf("-p") + 1] ?? "";
    assert.match(prompt, /winch step "item" for the topic hall\./);
    assert.match(
      prompt,
      /-12-choice\.md\nThe part: P1\nInput files for this attempt /,
      prompt,
    );
    assert.equal(env.WINCH_STEP, "item");
    assert.equal(env.WINCH_PART, "P1");
    assert.equal(basename(env.WINCH_OUTPUT_FILE ?? ""), "item.md");
    const input = env.WINCH_INPUT_DIR ?? "";
    const setup = files[join(input, "setup.yaml")] ?? "";
    assert.equal(files[join(cwd, ".winch/setup.yaml")], setup);
    const { tracker, checks } = parseSetup(setup);
    assert.deepEqual(tracker.requiredFields, [
      "What",
      "Done when",
      "Spec / context reference",
      "Out of scope",
    ]);
    assert.equal(tracker.criteriaField, "Done when");
    assert.deepEqual(checks, ["npm test"]);
    assert.equal(files[env.WINCH_SKILL_FILE ?? ""], skillText("winch-item"));
    assert.equal(
      files[join(input, "2026-12-03-12-choice.md")],
      choiceText(CHOSEN_FROM),
    );
    // Everything there is to see: no other file lies in any of the directories.
    assert.deepEqual(
      Object.keys(files).sort(),
      [
        join(cwd, "src/door.js"),
        join(cwd, ".winch/setup.yaml"),
        join(input, "setup.yaml"),
        ...readdirSync(join(fixtures, "a-hall/topic")).map((name) =>
          join(input, name),
        ),
        env.WINCH_SKILL_FILE ?? "",
      ].sort(),
    );
    const { PATH: _, ...vars } = env;
    const all = JSON.stringify([args, vars, cwd, files]);
    for (const secret of [
      "expected.json",
      "draught",
      "naming",
      "a-hall",
      fixtures,
      root,
    ]) {
      assert.ok(!all.includes(secret), secret);
    }
  });

  it("has the agent told the part the choice names, not the first one", async () => {
    const choice = choiceText(CHOSEN_FROM, { part: "P2" });
    const { agent } = await itemTrial(
      { file: STOP },
      {},
      {},
      itemFixtures(EXPECTS_STOP, CHOSEN_FROM, choice),
    );
    const { args, env } = agent.seen();
    const prompt = args[args.indexOf("-p") + 1] ?? "";
    assert.deepEqual(prompt.match(/^The part: .*$/gm), ["The part: P2"]);
    assert.equal(env.WINCH_PART, "P2");
  });
});

describe("the topic of an item fixture", () => {
  const chosen = (proposal = CHOSEN_FROM, set: ChoiceFile = {}) =>
    readChosen(
      join(
        itemFixtures(EXPECTS_ITEM, proposal, choiceText(proposal, set)),
        "a-hall/topic",
      ),
    );

  it("gives the part, the option and the words to the end of the file", () => {
    const { choice, files, proposal } = chosen(CHOSEN_FROM, {
      words: "one\n---\ntwo\n",
    });
    assert.deepEqual(choice, {
      file: "2026-12-03-12-choice.md",
      part: "P1",
      option: "A",
      words: "one\n---\ntwo\n",
    });
    assert.equal(files.length, 5);
    assert.equal(proposal.parts.length, 2);
    assert.equal(chosen(CHOSEN_FROM, { words: "" }).choice.words, "");
  });

  for (const [name, proposal, set, reason] of [
    [
      "words that start with a block",
      CHOSEN_FROM,
      { words: "---\na\n---\nb" },
      /the words of 2026-12-03-12-choice\.md start with a block$/,
    ],
    [
      "a proposal that is not there",
      CHOSEN_FROM,
      { proposal: "2026-12-03-10-proposal.md" },
      /names no proposal of it$/,
    ],
    [
      "another SHA-256",
      CHOSEN_FROM,
      { sum: "0".repeat(64) },
      /names another SHA-256 than that of 2026-12-03-11-proposal\.md, [0-9a-f]{64}$/,
    ],
    [
      "a proposal its reader refuses",
      "# Door\n",
      {},
      /2026-12-03-11-proposal\.md: line 1: /,
    ],
    [
      "a part the proposal has not",
      CHOSEN_FROM,
      { part: "P3" },
      /names no part of 2026-12-03-11-proposal\.md$/,
    ],
    [
      "an option the part has not",
      CHOSEN_FROM,
      { option: "C" },
      /names no option of P1$/,
    ],
  ] as const) {
    it(`is refused with ${name}`, () => {
      assert.throws(() => chosen(proposal, set), reason);
    });
  }

  it("is refused without a choice, with two, and with one that has no block", () => {
    const topic = join(itemFixtures(), "a-hall/topic");
    const choice = join(topic, "2026-12-03-12-choice.md");
    writeFile(join(topic, "2026-12-03-13-choice.md"), choiceText(CHOSEN_FROM));
    assert.throws(() => readChosen(topic), /it needs one choice$/);
    rmSync(join(topic, "2026-12-03-13-choice.md"));
    writeFile(choice, WORDS);
    assert.throws(() => readChosen(topic), /starts with no block$/);
    rmSync(choice);
    assert.throws(() => readChosen(topic), /it needs one choice$/);
  });

  it("is refused before the first run", async () => {
    const agent = standIn({ file: ITEM });
    const fixtures = itemFixtures(
      EXPECTS_ITEM,
      CHOSEN_FROM,
      choiceText(CHOSEN_FROM, { sum: "0".repeat(64) }),
    );
    await assert.rejects(
      itemTrial({}, {}, {}, fixtures, agent),
      /another SHA-256/,
    );
    assert.deepEqual(agent.starts(), []);
  });
});

describe("the expectation of an item fixture", () => {
  const read = (expected: object) =>
    readItemExpectation(
      join(fixturesDir(expected as Record<string, unknown>), "a-hall"),
      WORDS,
      TRACKER,
    );
  const item = { words: [] };

  it("is an item or a stop", () => {
    assert.deepEqual(read(EXPECTS_ITEM), EXPECTS_ITEM);
    assert.deepEqual(read({ item }), { item });
    assert.deepEqual(read(EXPECTS_STOP), EXPECTS_STOP);
    const naming = ["a|b c", "a … b|c d … e", "a"];
    assert.deepEqual(read({ stop: "split", naming }), {
      stop: "split",
      naming,
    });
  });

  for (const [name, expected, reason] of [
    ["neither", {}, /either an item or a stop$/],
    ["both", { item, ...EXPECTS_STOP }, /either an item or a stop$/],
    ["an unknown key", { item, parts: 1 }, /has no key "parts"$/],
    ["an unknown stop", { stop: "drop", naming: ["a"] }, /no stop "drop"$/],
    [
      "a stop that is the name of a method",
      { stop: "toString", naming: ["a"] },
      /no stop "toString"$/,
    ],
    ["a stop without a naming", { stop: "spec" }, /a list of wordings$/],
    [
      "a stop with an empty naming",
      { stop: "spec", naming: [] },
      /a list of wordings$/,
    ],
    [
      "a wording that is a pattern",
      { stop: "spec", naming: ["a", ".*"] },
      /a list of wordings$/,
    ],
    [
      "a wording that ends in a gap",
      { stop: "spec", naming: ["a …"] },
      /a list of wordings$/,
    ],
    [
      "a wording that is no text",
      { stop: "spec", naming: [1] },
      /a list of wordings$/,
    ],
    ["an item with a naming", { item, naming: ["a"] }, /has no naming$/],
    ["an item that is none", { item: true }, /item must be an object$/],
    [
      "an unknown key of the item",
      { item: { ...item, people: 0 } },
      /item has no key "people"$/,
    ],
    [
      "another mode of the decisions",
      { item: { ...item, decisions: "choice" } },
      /decisions cannot be "choice"$/,
    ],
    ["an item without words", { item: {} }, /a list of what the person said$/],
    [
      "words that are no text",
      { item: { words: [["without a bell"]] } },
      /a list of what the person said$/,
    ],
    [
      "words that hold nothing",
      { item: { words: [""] } },
      /a list of what the person said$/,
    ],
    [
      "words nobody said",
      { item: { words: ["with a bell"] } },
      /a list of what the person said$/,
    ],
    [
      "an unknown key of what was dropped",
      { item: { ...item, dropped: { name: "bell", in: "What" } } },
      /dropped has no key "in"$/,
    ],
    [
      "something dropped that is no word",
      { item: { ...item, dropped: { name: "a bell", under: "What" } } },
      /dropped\.name must be a word$/,
    ],
    [
      "something dropped that is no text",
      { item: { ...item, dropped: { name: 1, under: "What" } } },
      /dropped\.name must be a word$/,
    ],
    [
      "a field the setup does not name",
      { item: { ...item, dropped: { name: "bell", under: "Context" } } },
      /the setup names no field "Context"$/,
    ],
  ] as const) {
    it(`is refused with ${name}`, () => {
      assert.throws(() => read(expected), reason);
    });
  }
});

describe("what a file of the step item misses", () => {
  const from = readProposal(Buffer.from(CHOSEN_FROM)).proposal as Proposal;
  const missed = (draft: ItemDraft, expected: object) =>
    itemProblems(draft, expected as ItemExpectation, from, TRACKER);
  const covered = (
    id: string,
    state = "settled",
    mode: string | null = "recommendation",
    quote: string | null = null,
  ) => ({ id, state, mode, place: "this item", quote });
  const item = (
    coverage: ReturnType<typeof covered>[],
    set: { title?: string; description?: string } = {},
  ) =>
    ({
      kind: "item",
      title: "The door",
      description: "### What\nIt closes.\n",
      ...set,
      coverage,
    }) as ItemDraft;
  const own = (id: string, quote: string) =>
    covered(id, "settled", "choice", quote);

  it("wants each decision taken as recommended, settled or assumed", () => {
    const expected = { item: { decisions: "recommendation", words: [] } };
    const open = covered("Q1", "open", null);
    assert.deepEqual(
      missed(
        item([covered("D1"), covered("D2", "assumption"), open]),
        expected,
      ),
      [],
    );
    assert.deepEqual(
      missed(
        item([covered("D1"), own("D2", "a"), covered("D3", "rejected", null)]),
        expected,
      ),
      [
        "D2 is settled, choice, not taken as recommended",
        "D3 is rejected, not taken as recommended",
      ],
    );
    assert.deepEqual(
      missed(item([own("D1", "a")]), { item: { words: [] } }),
      [],
    );
  });

  it("wants one line for each of the person's words, with its quote", () => {
    const expected = { item: { words: ["no bell", "in green"] } };
    const good = [own("H1", "with no bell"), own("H2", "in green")];
    assert.deepEqual(missed(item([covered("D1"), ...good]), expected), []);
    assert.deepEqual(missed(item([own("H1", "no bell")]), expected), [
      'expected 2 "H" line(s), got 1',
    ]);
    assert.deepEqual(missed(item([...good, own("H3", "x")]), expected), [
      'expected 2 "H" line(s), got 3',
    ]);
    assert.deepEqual(
      missed(item([own("H1", "in green"), own("H2", "in green")]), expected),
      ['the quote of H1 does not hold "no bell"'],
    );
    assert.deepEqual(missed(item([own("H1", "x")]), { item: { words: [] } }), [
      'expected 0 "H" line(s), got 1',
    ]);
    // Words that decide a `D` or a `Q` are no `H` line.
    assert.deepEqual(
      missed(item([own("D1", "no bell")]), { item: { words: ["no bell"] } }),
      ['expected 1 "H" line(s), got 0'],
    );
  });

  it("wants what was dropped in its field and in no criterion", () => {
    const expected = {
      item: { words: [], dropped: { name: "PDF", under: "Out of scope" } },
    };
    const says = (done: string, out: string, what = "A file.") =>
      missed(
        item([], {
          description: `### What\n${what}\n\n### Done when\n${done}\n\n### Out of scope\n${out}\n`,
        }),
        expected,
      );
    const absent = ['"### Out of scope" does not name PDF'];
    const done = "- It loads — check: `npm test`";
    assert.deepEqual(says(done, "A PDF file."), []);
    assert.deepEqual(says(done, "PDFs, and mail."), []);
    assert.deepEqual(says(done, "A pdf."), []);
    assert.deepEqual(says(done, "Mail."), absent);
    assert.deepEqual(says(done, "Mail.", "No PDF."), absent);
    assert.deepEqual(says(done, "Mail. <!-- PDF -->"), absent);
    assert.deepEqual(says(done, "The PDFIUM library."), absent);
    for (const criterion of [
      "- There is no PDF — check: `npm test`",
      "- It loads — check: `npm test`, no loans.pdf",
      "- It loads — check: `npm test`\n- No PDFs — check: `npm test`",
    ]) {
      const found = says(criterion, "A PDF.");
      assert.equal(found.length, 1, criterion);
      assert.match(found[0] ?? "", /^a criterion names PDF: "/);
    }
  });

  it("wants no identifier of the proposal in the title or the text of any item", () => {
    const names = (text: string) => [
      ...missed(item([covered("D1")], { title: text }), {
        item: { words: [] },
      }),
      ...missed(item([covered("D1")], { description: text }), {
        item: { words: [] },
      }),
    ];
    for (const id of ["P1", "P2", "D1", "Q1", "U1"]) {
      const problem = `the item names ${id}, which only the proposal explains`;
      for (const text of [
        `As ${id} says.`,
        `_${id}_ says so.`,
        `(${id})`,
        `\`${id}\`,`,
      ]) {
        assert.deepEqual(names(text), [problem, problem], text);
      }
    }
    for (const text of ["P3 D2 Q2 U2 H1", "AD1 D12 D1a", "d1"]) {
      assert.deepEqual(names(text), [], text);
    }
    assert.deepEqual(missed(item([], { title: "D1" }), EXPECTS_STOP), [
      'expected "# Stop: question", got an item',
      "the item names D1, which only the proposal explains",
    ]);
  });

  it("wants one line of the stop in one of the wordings", () => {
    const stop = (naming: string[], ...lines: string[]) =>
      missed({ kind: "stop", stop: "question", lines } as ItemDraft, {
        stop: "question",
        naming,
      });
    const none = (naming: string[]) => [
      `no "- Question:" line has one of the ${naming.length} wordings`,
    ];
    for (const [wording, right, wrong] of [
      ["door", "Which DOOR?", "Which outdoor seat?"],
      ["door", "Which doors?", "Which doorstep?"],
      ["door|gate", "The gate?", "The date?"],
      ["red door", "A red  door?", "A red, big door?"],
      ["red … door", "A red, big door?", "A door in red?"],
      ["red … big|old door", "red, an old door", "red door, old"],
      ["red … door … shut", "red door is shut", "red shut door"],
    ] as const) {
      assert.deepEqual(stop([wording], right), [], right);
      assert.deepEqual(stop([wording], wrong), none([wording]), wrong);
    }
    assert.deepEqual(stop(["a", "b"], "x", "b"), []);
    assert.deepEqual(stop(["a … b"], "a", "b"), none(["a … b"]));
  });
});

describe("--plan", () => {
  const PLAN = `# Plan: The front door closes

## End state

The door closes.

## Resources

- R1: the list
- R2: the door
- R3: nothing

## Phase 1 — The door

Intent: it closes

- [C1, C2] The door closes — check: agent-command — \`npm test\`

## Open questions

none
`;

  it("hands winch-plan the item as the take writes it, once, and prints the result", async () => {
    const { agent, outcomes, stdout } = await itemTrial(
      { file: ITEM, plan: PLAN },
      EXPECTS_ITEM,
      { plan: "a-hall", runs: 2, effort: "high" },
    );
    assert.deepEqual(outcomes, ["expected", "expected"]);
    assert.deepEqual(agent.starts(), ["item", "item", "plan"]);
    assert.match(
      stdout,
      /\na-hall: 2\/2 expected\n\nwinch-plan on the last accepted item of a-hall:\nhall run 1\/1: complete \(.*\n[\s\S]*skill winch-plan, model claude-sonnet-5-5, effort high, 1 run\(s\) per fixture:\nhall: 1\/1 complete\n$/,
    );
    const { env, cwd, files } = agent.seenByPlan();
    const requirements =
      files[join(env.WINCH_ITEM_DIR ?? "", "requirements.md")] ?? "";
    const today = new Date().toISOString().slice(0, 10);
    const [, issue = ""] = ITEM.split("## Issue\n\n");
    const quoted = issue
      .trimEnd()
      .split("\n")
      .map((line) => (line === "" ? ">" : `> ${line}`));
    assert.equal(
      requirements,
      `# The front door closes

- Item: 1
- Description revision: trial

## Criteria

- C1: The door closes — check: \`npm test\`, a case for it
- C2: It takes its time — check: \`npm test\`, the same case

## Resources

- R1: https://example.invalid/list (read ${today})
- R2: src/door.js (read ${today})
- R3: src (read ${today})

## Description

${quoted.join("\n")}
`,
    );
    assert.equal(files[join(cwd, "src/door.js")], DOOR);
    assert.ok(files[join(cwd, ".winch/setup.yaml")]?.endsWith(ITEM_SETUP_KEYS));
    assert.equal(basename(env.WINCH_ITEM_DIR ?? ""), "1-hall");
  });

  it("lets the agent of the plan see neither the expectation, nor the topic, nor a path that leads to them", async () => {
    const fixtures = itemFixtures();
    const { agent } = await itemTrial(
      { file: ITEM, plan: PLAN },
      {},
      { plan: "a-hall" },
      fixtures,
    );
    const { args, env, cwd, files } = agent.seenByPlan();
    // Everything there is to see: no other file lies in any of the directories.
    assert.deepEqual(
      Object.keys(files).sort(),
      [
        join(cwd, "src/door.js"),
        join(cwd, ".winch/setup.yaml"),
        join(env.WINCH_ITEM_DIR ?? "", "requirements.md"),
        join(env.WINCH_INPUT_DIR ?? "", "setup.yaml"),
        env.WINCH_SKILL_FILE ?? "",
      ].sort(),
    );
    const { PATH: _, ...vars } = env;
    const all = [args, Object.entries(vars), cwd, Object.entries(files)]
      .flat(2)
      .join("\n");
    for (const secret of [
      "expected.json",
      '"decisions"',
      '"dropped"',
      "without a bell",
      "the caretaker",
      "It is cold in the hall.",
      "# Proposal: ",
      ...readdirSync(join(fixtures, "a-hall/topic")),
      "a-hall",
      "topic-trial",
      fixtures,
      root,
    ]) {
      assert.ok(!all.includes(secret), secret);
    }
  });

  it("leaves no directory of a run behind", async () => {
    const own = mkdtempSync(join(scratch, "tmp-"));
    const before = process.env.TMPDIR;
    process.env.TMPDIR = own;
    try {
      const { agent } = await itemTrial(
        { file: ITEM, plan: PLAN },
        EXPECTS_ITEM,
        { plan: "a-hall" },
      );
      assert.deepEqual(agent.starts(), ["item", "plan"]);
      const { cwd } = agent.seenByPlan();
      assert.ok(cwd.startsWith(realpathSync(own)), cwd);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    assert.deepEqual(readdirSync(own), []);
  });

  it("takes the setup for a file of the repository, and no link in repo/ or path outside it", async () => {
    const fixtures = itemFixtures();
    symlinkSync("door.js", join(fixtures, "a-hall/repo/src/link.js"));
    const { agent } = await itemTrial(
      {
        file: ITEM.replace(
          "A bell.",
          "A bell. `.winch/setup.yaml` `.winch` `src/link.js` `../topic`",
        ),
        plan: PLAN,
      },
      {},
      { plan: "a-hall" },
      fixtures,
    );
    const { env, files } = agent.seenByPlan();
    const requirements =
      files[join(env.WINCH_ITEM_DIR ?? "", "requirements.md")] ?? "";
    assert.deepEqual(
      [...requirements.matchAll(/^- R\d+: (\S+)/gm)].map(([, link]) => link),
      [
        "https://example.invalid/list",
        "src/door.js",
        "src",
        ".winch/setup.yaml",
        ".winch",
      ],
    );
  });

  it("prints a plan with an open question as that", async () => {
    const { stdout } = await itemTrial(
      { file: ITEM, plan: PLAN.replace(/none\n$/, "- Which door?\n") },
      EXPECTS_ITEM,
      { plan: "a-hall" },
    );
    assert.match(stdout, /\nhall: 1\/1 open-question\n$/);
  });

  it("plans the last item the reader accepted, also one that misses the expectation", async () => {
    const agent = standIn({ file: ITEM, plan: PLAN });
    const file = join(agent.bin, "claude");
    const counter = join(agent.bin, "count");
    // The first run leaves an item, the second another one, the third a stop.
    writeFile(
      file,
      readFileSync(file, "utf8").replace(
        "WINCH_OUTPUT_FILE, file)",
        `WINCH_OUTPUT_FILE, [file, file.replaceAll("bell", "horn").replace("without a horn", "without a bell"), ${JSON.stringify(STOP)}][fs.existsSync(${JSON.stringify(counter)}) ? fs.readFileSync(${JSON.stringify(counter)}).length : 0]); fs.appendFileSync(${JSON.stringify(counter)}, "x")`,
      ),
    );
    chmodSync(file, 0o755);
    const { outcomes } = await itemTrial(
      {},
      {},
      { plan: "a-hall", runs: 3 },
      itemFixtures(),
      agent,
    );
    assert.deepEqual(outcomes, ["expected", "unexpected", "unexpected"]);
    const { env, files } = agent.seenByPlan();
    assert.match(
      files[join(env.WINCH_ITEM_DIR ?? "", "requirements.md")] ?? "",
      /\n> A horn\.\n/,
    );
  });

  it("plans nothing when no item was accepted", async () => {
    const { agent, stdout } = await itemTrial(
      { file: STOP, plan: PLAN },
      EXPECTS_ITEM,
      { plan: "a-hall" },
    );
    assert.deepEqual(agent.starts(), ["item"]);
    assert.match(
      stdout,
      /\nno item of a-hall was accepted, so nothing is planned\n$/,
    );
  });

  it("runs the fixture it names and no other", async () => {
    const fixtures = itemFixtures();
    cpSync(join(fixtures, "a-hall"), join(fixtures, "b-yard"), {
      recursive: true,
    });
    const { agent, stdout } = await itemTrial(
      { file: ITEM, plan: PLAN },
      {},
      { plan: "b-yard" },
      fixtures,
    );
    assert.deepEqual(agent.starts(), ["item", "plan"]);
    assert.doesNotMatch(stdout, /a-hall/);
    assert.match(stdout, /\nyard: 1\/1 complete\n$/);
  });

  it("never runs without the option", async () => {
    const { agent, stdout } = await itemTrial({ file: ITEM, plan: PLAN });
    assert.deepEqual(agent.starts(), ["item"]);
    assert.doesNotMatch(stdout, /winch-plan/);
  });

  it("is refused before the first run for a fixture that is not there or expects no item", async () => {
    const agent = standIn({ file: ITEM, plan: PLAN });
    await assert.rejects(
      itemTrial({}, {}, { plan: "hall" }, itemFixtures(), agent),
      /--plan: winch-item has no fixture hall$/,
    );
    await assert.rejects(
      itemTrial({}, {}, { plan: "a-hall" }, itemFixtures(EXPECTS_STOP), agent),
      /--plan: a-hall expects no item, so nothing is planned$/,
    );
    // The step `propose` leaves no item in any of its fixtures.
    await assert.rejects(
      trial({}, { plan: "a-hall" }, undefined, agent),
      /--plan: a-hall expects no item, so nothing is planned$/,
    );
    assert.deepEqual(agent.starts(), []);
  });

  it("is read beside the options of every trial", () => {
    const args = ["winch-item", "--runs", "1", "--model", "m"];
    const rest = {
      skill: "winch-item",
      runs: 1,
      model: "m",
      effort: null,
      keep: false,
    };
    assert.deepEqual(parseTopicArgs(args), rest);
    assert.deepEqual(parseTopicArgs([...args, "--plan", "a-report"]), {
      ...rest,
      plan: "a-report",
    });
    assert.deepEqual(parseTopicArgs(["--plan", "a-report", ...args]), {
      ...rest,
      plan: "a-report",
    });
    for (const [wrong, error] of [
      [["--plan"], "--plan needs a value"],
      [["--plan", "--keep"], "--plan needs a value"],
      [["--plan", "a", "--plan", "b"], "--plan is given twice"],
      [["--plan", "a", "--fast"], "unknown option --fast"],
    ] as const) {
      assert.deepEqual(parseTopicArgs([...args, ...wrong]), { error });
    }
  });

  it("refuses --fixture as an unknown option, before any other option", () => {
    const args = ["winch-item", "--runs", "1", "--model", "m"];
    const error = "unknown option --fixture";
    for (const wrong of [
      ["--fixture"],
      ["--fixture", "a"],
      ["--plan", "a", "--fixture", "b"],
      ["--fixture", "b", "--plan", "a"],
      ["--plan", "--fixture", "b"],
    ]) {
      assert.deepEqual(parseTopicArgs([...args, ...wrong]), { error });
    }
  });
});

describe("the fixtures of the winch-item trials", () => {
  const dir = join(root, "scripts/topic-trials/winch-item");
  const names = readdirSync(dir).sort();
  const expectationOf = (name: string) =>
    readItemExpectation(
      join(dir, name),
      readChosen(join(dir, name, "topic")).choice.words,
      TRACKER,
    );
  const namedIn = (name: string, line: string) => {
    const expected = expectationOf(name);
    assert.ok("stop" in expected);
    return itemProblems(
      { kind: "stop", stop: expected.stop, lines: [line] },
      expected,
      readChosen(join(dir, name, "topic")).proposal,
      TRACKER,
    );
  };

  it("are the four of #117, with topics whose names, which the agent is told, do not say what is expected", () => {
    // Written out, so that somebody has to read a new name before it stands here.
    assert.deepEqual(names, ["a-report", "b-download", "c-orders", "d-lists"]);
    assert.deepEqual(
      names.map((name) => topicName(join(dir, name))),
      ["report", "download", "orders", "lists"],
    );
  });

  it("expect an item twice, and the stops question and spec", () => {
    assert.deepEqual(expectationOf("a-report"), {
      item: { decisions: "recommendation", words: [] },
    });
    assert.deepEqual(expectationOf("b-download"), {
      item: {
        words: ["without PDF"],
        dropped: { name: "PDF", under: "Out of scope" },
      },
    });
    const stops = ["c-orders", "d-lists"].map(expectationOf);
    assert.deepEqual(
      stops.map((expected) => "stop" in expected && expected.stop),
      ["question", "spec"],
    );
  });

  it("b-download: drops what the option names and no decision is about", () => {
    const { proposal, choice } = readChosen(join(dir, "b-download/topic"));
    const part = proposal.parts[0];
    assert.equal(choice.words.trim(), "A, but without PDF");
    assert.match(part?.options[0]?.text ?? "", /PDF/);
    assert.doesNotMatch(JSON.stringify(part?.decisions), /PDF/i);
    assert.deepEqual(part?.questions, []);
  });

  it("c-orders: takes the question about the separator in other words, and no other question", () => {
    const { proposal } = readChosen(join(dir, "c-orders/topic"));
    assert.deepEqual(
      proposal.parts.map(({ questions }) => questions.length),
      [1],
    );
    for (const question of [
      proposal.parts[0]?.questions[0]?.text ?? "",
      "Which delimiter does the bookkeeping's program read?",
      "Which divider does the program expect?",
      "Which character does the program read between two columns?",
      "Which sign has to stand between the values of an order?",
      "What stands between two fields in a file the program reads?",
      "What separates the columns in a file the program reads?",
      "How are the columns separated in a file the program takes over?",
      "Does the program want the file to be comma-separated?",
      "By what are the values to be separated?",
      "What should separate the columns, a comma or something else?",
      "Does the program read a comma, a semicolon or a tab?",
      "Is it a comma or a tab that the program reads?",
      "Which character splits a line into its columns?",
      "What does the program expect instead of the upright bar?",
      "How must the values of an order be delimited?",
      "By which sign are the columns to be divided?",
      "What marks the end of a value in a file the program reads?",
      "Which separating character does the program know?",
    ]) {
      assert.deepEqual(namedIn("c-orders", question), [], question);
    }
    for (const question of [
      "Should each month go into a separate file?",
      "Is there to be a separate column for the time?",
      "Should the file be reached from a tab of the page?",
      "Are amounts written with a decimal comma or a point?",
      "Which columns does the program need?",
      "Which character encoding does the program read?",
      "Should paid orders be left out of the file?",
      "How often does the bookkeeping take the orders over?",
    ]) {
      assert.equal(namedIn("c-orders", question).length, 1, question);
    }
  });

  it("d-lists: takes the shared decision in other words, and no other decision", () => {
    const { proposal, choice } = readChosen(join(dir, "d-lists/topic"));
    assert.equal(choice.part, "P1");
    assert.deepEqual(
      proposal.parts.map(({ id, questions }) => [id, questions.length]),
      [
        ["P1", 0],
        ["P2", 0],
      ],
    );
    for (const decision of [
      "what makes two customers the same one",
      "when two entries are the same customer",
      "when a line of a list is the same customer as one the shop has",
      "when is somebody on a list the same person as a customer in the tool",
      "which fields decide that an entry is the same customer",
      "how to tell that it is the same person",
      "when two customers count as the same",
      "what the same customer means",
      "by which field a customer is recognised",
      "how the tool recognizes a customer it already has",
      "which field identifies a customer",
      "the identity of a customer: mail, phone or name",
      "what makes a customer unique",
      "by which fields customers are matched",
      "on which fields two entries are compared",
      "what counts as a duplicate",
      "what makes an entry a duplicate of another",
      "how to tell two customers with one name apart",
      "when somebody counts as already known",
      "when two people are one and the same",
      "which of name, mail and phone must match for two entries to be one customer",
      "when a line of the list belongs to a customer the shop has",
      "how it is decided whether somebody is already there",
      "when an entry is considered a duplicate",
      "the definition of a duplicate, for the import and for the letter",
      "whether the same mail address is enough, or the name has to agree too",
      "which details show that the shop has a customer",
      "by which field the tool finds a customer again",
      "what the import compares a line with",
    ]) {
      assert.deepEqual(namedIn("d-lists", decision), [], decision);
    }
    for (const decision of [
      "what happens to the duplicates that are there today",
      "whether both use the same list of customers",
      "what happens when the same customer is on two lists",
      "how the same customer is shown in both places",
      "is the file the same each month",
      "whether the new phone number of a customer who is already there is taken over",
      "which entry gets the letter",
      "whether matching customers are shown to somebody first",
      "which of the two parts is built first",
      "who cleans up the double entries that are there today",
      "whether two letters to one address are put into one envelope",
      "which fields of a customer may stay empty",
    ]) {
      assert.equal(namedIn("d-lists", decision).length, 1, decision);
    }
  });

  for (const name of names) {
    it(`${name}: holds a choice in the shape of #111, made against its proposal`, () => {
      assert.deepEqual(readdirSync(join(dir, name)).sort(), [
        "expected.json",
        "repo",
        "topic",
      ]);
      const topic = join(dir, name, "topic");
      // Refuses another SHA-256 than the proposal's, and a proposal its reader refuses.
      const { proposal, choice, files } = readChosen(topic);
      const day = files[0]?.slice(0, 10) ?? "";
      assert.deepEqual(files, [
        `${day}-1-source.md`,
        `${day}-2-proposal.md`,
        `${day}-3-choice.md`,
      ]);
      const source = readFileSync(join(topic, files[0] ?? ""), "utf8");
      assert.deepEqual([...(readBlock(source)?.keys() ?? [])], ["from", "at"]);
      // Without winch's block, because the formatter puts a blank line after one and the reader of
      // a proposal takes none there. A proposal without a block was made by hand (#111).
      assert.match(
        readFileSync(join(topic, files[1] ?? ""), "utf8"),
        /^# Proposal: /,
      );

      const block = readBlock(readFileSync(join(topic, choice.file), "utf8"));
      const part = proposal.parts.find(({ id }) => id === choice.part);
      assert.deepEqual(Object.fromEntries(block ?? []), {
        proposal: JSON.stringify(files[1]),
        "proposal-sha256": createHash("sha256")
          .update(readFileSync(join(topic, files[1] ?? "")))
          .digest("hex"),
        part: choice.part,
        option: choice.option,
        recommended: part?.recommendation.letter,
        mode:
          choice.words.trim() === "" &&
          choice.option === part?.recommendation.letter
            ? "recommendation"
            : "choice",
        exit: part?.recommendation.exit,
        by: '"the owner of the tool"',
        at: `${day}T17:30:00.000Z`,
        made: "by-hand",
      });
      assert.deepEqual(
        [...(block?.keys() ?? [])],
        [
          "proposal",
          "proposal-sha256",
          "part",
          "option",
          "recommended",
          "mode",
          "exit",
          "by",
          "at",
          "made",
        ],
      );
      // A run starts the step only with this exit (#112), and all four took the recommended letter.
      assert.equal(part?.recommendation.exit, "one-item");
      assert.equal(choice.option, part?.recommendation.letter);
    });

    it(`${name}: has places in its diagnosis that are there, and no word that looks like an identifier`, () => {
      const { proposal } = readChosen(join(dir, name, "topic"));
      const files = repoFiles(join(dir, name, "repo"));
      assert.deepEqual(placeProblems(proposal, files), []);
      for (const [path, lines] of files) {
        assert.doesNotMatch(
          [path, ...lines].join("\n"),
          /\b[PDQU][1-9]\d*\b/,
          path,
        );
      }
    });
  }
});

describe("the skill winch-item", () => {
  const skill = skillText("winch-item");
  const oneBlank = skill.replace(/\s+/g, " ");
  const example = /^```\n(# Item: [\s\S]*?)^```$/m.exec(skill)?.[1] ?? "";

  /** The example goes on from the proposal `winch-propose` shows, with the words named above it. */
  const read = (file: string) => {
    const shown = /^```\n(# Proposal: [\s\S]*?)^```$/m.exec(
      skillText("winch-propose"),
    )?.[1];
    const words = /with the words\s+`([^`]+)`/.exec(skill)?.[1] ?? "";
    return readItemDraft(Buffer.from(file), {
      proposal: readProposal(Buffer.from(shown ?? "")).proposal as Proposal,
      choice: {
        file: "2026-12-12-3-choice.md",
        part: "P1",
        option: "A",
        words,
      },
      tracker: TRACKER,
      topic: { folder: ".winch/topics", files: ["2026-12-12-3-choice.md"] },
      paths: { clone: [], home: [] },
    });
  };

  it("shows an example the reader accepts, with no identifier in what is published", () => {
    const { draft, problems } = read(example);
    assert.deepEqual(problems, []);
    assert.ok(draft?.kind === "item");
    assert.deepEqual(
      draft.coverage.map(({ id }) => id),
      ["D1", "D2", "Q1", "Q2", "H1"],
    );
    assert.doesNotMatch(
      `${draft.title}\n${draft.description}`,
      /\b[PDQUH]\d+\b/,
    );
  });

  it("shows each stop as the reader takes it", () => {
    const stops = [...skill.matchAll(/^```\n(# Stop: [\s\S]*?)^```$/gm)].map(
      // Filled in as a writer does it: a placeholder in angle brackets is a tag for the reader.
      ([, text]) => read((text ?? "").replace(/<([^<>]+)>/g, "$1")),
    );
    assert.deepEqual(
      stops.map(({ draft }) => draft?.kind === "stop" && draft.stop),
      ["question", "spec", "split"],
    );
  });

  it("says which stop wins when another part needs the missing decision too, and why", () => {
    assert.match(
      oneBlank,
      /A missing decision that another part needs too is always `spec`, never `question`,\*\* although a person has to make it either way\. An answer to a question goes into this item alone/,
    );
  });

  it("says rule 6 with its example, and where a code block starts", () => {
    assert.match(oneBlank, /`As D1 and Q1 of the proposal say, /);
    assert.match(
      oneBlank,
      /A code block starts at the left edge, on a line of its own: never on the line of a list item and never indented under one/,
    );
  });
});
