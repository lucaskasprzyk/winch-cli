import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  type ChangedFile,
  COMPARE_FILE_LIMIT,
  type Fetch,
  type GuardEnv,
  guard,
  ITEM_FOLDERS,
  isOwnerReserved,
  main,
  nextLink,
  OWNER_INPUT,
  OWNER_RESERVED,
  type Plan,
  quote,
  reservedMatches,
  submit,
} from "../.github/workflows/review-guard.ts";

const API = "https://api.github.com";
const REPO = "acme/widgets";
const OWNER = "acme-owner";
const APP = "winch-author-lab[bot]";
const SHA = "a".repeat(40);
const TIP = "b".repeat(40);
const MERGE_BASE = "c".repeat(40);
const MOVED = "d".repeat(40);
const BRANCH = "owner/7-guards";
const PULL = `GET /repos/${REPO}/pulls/7`;
const COMPARE = `GET /repos/${REPO}/compare/${TIP}...${SHA}?per_page=1`;
const ACTIVITY = `GET /repos/${REPO}/activity?${new URLSearchParams({ ref: `refs/heads/${BRANCH}`, per_page: "100" })}`;
const REVIEWS = `POST /repos/${REPO}/pulls/7/reviews`;
const DISMISS = `PUT /repos/${REPO}/pulls/7/reviews/99/dismissals`;
const REVIEW = `GET /repos/${REPO}/pulls/7/reviews/99`;
const REPOSITORY = `GET /repos/${REPO}`;
const TREE = `GET /repos/${REPO}/git/trees/${SHA}`;
const BRANCH_MAIN = `GET /repos/${REPO}/branches/main`;
const RULES = `GET /repos/${REPO}/rules/branches/main?per_page=100`;
const STATUS = `GET /repos/${REPO}/commits/${SHA}/status?per_page=100`;
// GitHub Actions, the app of every check run of check.yml (the branch protection of main names it).
const ACTIONS_APP = 15368;

interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

type Routes = Record<string, Reply | Reply[]>;

interface Call {
  key: string;
  body: unknown;
}

function stub(routes: Routes) {
  const calls: Call[] = [];
  const used = new Map<string, number>();
  const fetch: Fetch = async (url, init) => {
    assert.ok(url.startsWith(`${API}/`), url);
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.authorization, "Bearer test-token-not-real");
    const key = `${init.method} ${url.slice(API.length)}`;
    calls.push({
      key,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    const route = routes[key];
    if (route === undefined) {
      return new Response(JSON.stringify({ message: `no stub for ${key}` }), {
        status: 500,
      });
    }
    let reply: Reply;
    if (Array.isArray(route)) {
      const index = used.get(key) ?? 0;
      used.set(key, index + 1);
      reply = route[Math.min(index, route.length - 1)] as Reply;
    } else {
      reply = route;
    }
    return new Response(reply.text ?? JSON.stringify(reply.body ?? null), {
      status: reply.status ?? 200,
      headers: reply.headers ?? {},
    });
  };
  return { fetch, calls, keys: () => calls.map((call) => call.key) };
}

function pull(
  options: {
    head?: string;
    author?: string;
    authorType?: string;
    headRepo?: string | null;
    baseRef?: string;
    state?: string;
  } = {},
): Reply {
  return {
    body: {
      state: options.state ?? "open",
      head: {
        sha: options.head ?? SHA,
        ref: BRANCH,
        repo:
          options.headRepo === null
            ? null
            : { full_name: options.headRepo ?? REPO },
      },
      base: { ref: options.baseRef ?? "main", repo: { full_name: REPO } },
      user: {
        login: options.author ?? OWNER,
        type: options.authorType ?? "User",
      },
    },
  };
}

function file(
  filename: string,
  status = "modified",
  previous?: string,
): ChangedFile {
  return previous === undefined
    ? { filename, status }
    : { filename, status, previous_filename: previous };
}

function activity(actor: string, after: string, type = "push") {
  return {
    ref: `refs/heads/${BRANCH}`,
    before: "0".repeat(40),
    after,
    activity_type: type,
    actor: { login: actor, type: actor.endsWith("[bot]") ? "Bot" : "User" },
  };
}

// The check runs of one name on SHA, read with the query the guard sends.
function checkRunsKey(name: string, app: number | null = null): string {
  const query = new URLSearchParams({
    check_name: name,
    filter: "latest",
    per_page: "100",
  });
  if (app !== null) query.set("app_id", String(app));
  return `GET /repos/${REPO}/commits/${SHA}/check-runs?${query}`;
}

// Shaped after GET /repos/{owner}/{repo}/commits/{ref}/check-runs (docs.github.com/en/rest/checks/runs).
function checkRun(
  name: string,
  options: {
    status?: string;
    conclusion?: string | null;
    app?: number;
    head?: string;
  } = {},
) {
  return {
    name,
    head_sha: options.head ?? SHA,
    status: options.status ?? "completed",
    conclusion:
      options.conclusion === undefined ? "success" : options.conclusion,
    app: { id: options.app ?? ACTIONS_APP },
  };
}

function checkRuns(...runs: unknown[]): Reply {
  return { body: { total_count: runs.length, check_runs: runs } };
}

// Shaped after GET /repos/{owner}/{repo}/branches/main of this repository, read on 2026-12-10.
function protectedBranch(
  checks: { context: string; app_id: number | null }[] | null,
): Reply {
  return {
    body: {
      commit: { sha: TIP },
      protected: checks !== null,
      ...(checks === null
        ? {}
        : {
            protection: {
              enabled: true,
              required_status_checks: {
                checks,
                contexts: checks.map((check) => check.context),
                enforcement_level: "everyone",
              },
            },
          }),
    },
  };
}

// Shaped after GET /repos/{owner}/{repo}/rules/branches/main of this repository, read on 2026-12-10.
function branchRules(
  required: { context: string; integration_id?: number }[],
): Reply {
  return {
    body: [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          do_not_enforce_on_create: false,
          required_status_checks: required,
        },
      },
      { type: "pull_request", parameters: {} },
    ],
  };
}

// What main requires today: `check` of GitHub Actions by its protection, `guards` by its ruleset, both green.
const GREEN_CHECKS: Routes = {
  [BRANCH_MAIN]: protectedBranch([{ context: "check", app_id: ACTIONS_APP }]),
  [RULES]: branchRules([{ context: "guards" }]),
  [checkRunsKey("check", ACTIONS_APP)]: checkRuns(checkRun("check")),
  [checkRunsKey("guards")]: checkRuns(checkRun("guards")),
};

function world(options: {
  files: ChangedFile[];
  head?: string;
  author?: string;
  authorType?: string;
  headRepo?: string | null;
  baseRef?: string;
  activities?: unknown[];
  extra?: Routes;
}): Routes {
  return {
    [PULL]: pull(options),
    [REPOSITORY]: { body: { default_branch: "main" } },
    ...GREEN_CHECKS,
    [COMPARE]: {
      body: {
        merge_base_commit: { sha: MERGE_BASE },
        behind_by: 0,
        files: options.files,
      },
    },
    [ACTIVITY]: {
      body: options.activities ?? [activity(OWNER, SHA, "branch_creation")],
    },
    [TREE]: tree("100644"),
    ...options.extra,
  };
}

// Shaped after GET /git/trees/{sha} of this repository: `.claude/skills/verify`, a link, is an entry
// with mode "120000"; a regular file has "100644".
function tree(packageMode: string | null): Reply {
  return {
    body: {
      truncated: false,
      tree: [
        { path: "README.md", mode: "100644", type: "blob" },
        ...(packageMode === null
          ? []
          : [{ path: "package.json", mode: packageMode, type: "blob" }]),
      ],
    },
  };
}

function env(overrides: Partial<GuardEnv> = {}): GuardEnv {
  return {
    token: "test-token-not-real",
    checksToken: "test-token-not-real",
    repo: REPO,
    owner: OWNER,
    actor: OWNER,
    triggeringActor: OWNER,
    pr: "7",
    sha: SHA,
    verdict: "approve",
    body: "Looks right.",
    approveOwnerReserved: "false",
    ...overrides,
  };
}

async function runGuard(routes: Routes, overrides: Partial<GuardEnv> = {}) {
  const github = stub(routes);
  const lines: string[] = [];
  const plan = await guard(env(overrides), github.fetch, (line) =>
    lines.push(line),
  );
  return { plan, lines, log: lines.join("\n"), github };
}

function assertNoReview(keys: string[]) {
  assert.ok(
    keys.every((key) => key.startsWith("GET ")),
    `the guard only reads: ${keys.join(", ")}`,
  );
}

const APP_PULL = { author: "winch-author-lab", authorType: "Bot" };

describe("owner-reserved paths", () => {
  it("holds the issue's paths and the two the next pull request creates, in one list", () => {
    for (const entry of [
      ".github/workflows/",
      ".claude/",
      ".codex/",
      ".winch/",
      "templates/",
      ".github/CODEOWNERS",
    ]) {
      assert.ok(OWNER_RESERVED.includes(entry), entry);
    }
  });

  it("matches what is under a reserved path, the path itself and the guard's own file", () => {
    for (const path of [
      ".github/workflows/review.yml",
      ".github/workflows/review-guard.ts",
      ".claude/settings.json",
      ".codex/hooks.json",
      ".winch/setup.yaml",
      ".winch/bin/winch.js",
      "templates/winch.yml",
      ".github/CODEOWNERS",
      "CODEOWNERS",
      "docs/CODEOWNERS",
      ".claude",
      ".codex",
      ".winch",
      "templates",
      ".github/workflows",
    ]) {
      assert.ok(isOwnerReserved(path), path);
    }
  });

  it("matches a name that differs only in letter case, compatibility forms included", () => {
    for (const path of [
      ".Claude/settings.json",
      ".CODEX/hooks.json",
      ".GitHub/Workflows/check.yml",
      "Templates/x",
      ".github/codeowners",
      ".WINCH",
      ".github/workflowſ/check.yml",
    ]) {
      assert.ok(isOwnerReserved(path), path);
    }
  });

  it("does not match a sibling or a nested name", () => {
    for (const path of [
      ".claude-plugin/x.json",
      "docs/.claude/settings.json",
      "src/templates/x.ts",
      ".github/workflows-old/x.yml",
      ".github/pull_request_template.md",
      "CODEOWNERS.md",
      "package.json",
    ]) {
      assert.ok(!isOwnerReserved(path), path);
    }
  });

  it("leaves the item folders out of .winch/, and nothing else of it", () => {
    assert.equal(ITEM_FOLDERS, ".winch/items/");
    for (const path of [
      ".winch/items/42-x/plan.md",
      ".winch/items/42-x/phases/1.md",
      ".winch/items/42-x/requirements.md",
      ".winch/items/42-x/.winch/setup.yaml",
      ".winch/items/..42-x/plan.md",
    ]) {
      assert.ok(!isOwnerReserved(path), path);
    }
    for (const path of [
      ".winch/setup.yaml",
      ".winch/bin/winch.js",
      ".winch/items",
      ".winch/items/",
      ".winch/itemsX/plan.md",
      ".winch/items-old/42-x/plan.md",
      ".winch/items.md",
      ".winch/items\\42-x\\plan.md",
      ".winch/items/README.md",
      ".winch/items/42-x",
    ]) {
      assert.ok(isOwnerReserved(path), path);
    }
  });

  it("keeps a name of the item folders reserved when it has an empty, . or .. segment", () => {
    for (const path of [
      ".winch/items/../setup.yaml",
      ".winch/items/42-x/../../bin/winch.js",
      ".winch/items/42-x/..",
      ".winch/items/./42-x/plan.md",
      ".winch/items//42-x/plan.md",
      ".winch/items/42-x/",
      ".winch/items/42-x/./plan.md",
      ".winch/items/42-x//plan.md",
      ".winch/items/42-x/.",
    ]) {
      assert.ok(isOwnerReserved(path), path);
    }
  });

  it("leaves out only names that start with the item folders, not reserved names that hold them further in", () => {
    for (const path of [
      ".github/workflows/.winch/items/42-x/x.yml",
      ".winch/bin/.winch/items/42-x/x",
      ".claude/.winch/items/42-x/settings.json",
    ]) {
      assert.ok(isOwnerReserved(path), path);
    }
  });

  it("keeps the item folders reserved under a name that only folds to theirs", () => {
    for (const path of [
      ".WINCH/items/42-x/plan.md",
      ".winch/Items/42-x/plan.md",
      ".winch/ITEMS/42-x/plan.md",
      ".winch/itemſ/42-x/plan.md",
      ".winch/ıtems/42-x/plan.md",
      ".winch/ｉtems/42-x/plan.md",
    ]) {
      assert.ok(isOwnerReserved(path), path);
    }
  });

  it("counts a rename between an item folder and another place under .winch/, not one inside the item folders", () => {
    const matches = reservedMatches([
      file(".winch/items/42-x/setup.yaml", "renamed", ".winch/setup.yaml"),
      file(".winch/bin/winch.js", "renamed", ".winch/items/42-x/winch.js"),
      file(".winch/items/43-y/plan.md", "renamed", ".winch/items/42-x/plan.md"),
      file(".winch/items", "added"),
    ]);
    assert.deepEqual(
      matches.map((match) => match.line),
      [
        '".winch/items/42-x/setup.yaml" (renamed, from ".winch/setup.yaml")',
        '".winch/bin/winch.js" (renamed, from ".winch/items/42-x/winch.js")',
        '".winch/items" (added)',
      ],
    );
  });

  it("counts an added, modified, removed file and a rename into or out of a reserved path", () => {
    const matches = reservedMatches([
      file(".claude/a.json", "added"),
      file(".codex/hooks.json", "modified"),
      file(".winch/setup.yaml", "removed"),
      file(".github/workflows/x.yml", "renamed", "notes/x.yml"),
      file("notes/settings.json", "renamed", ".claude/settings.json"),
      file(".claude", "added"),
      file("src/main.ts", "modified"),
      file("src/b.ts", "renamed", "src/a.ts"),
    ]);
    assert.deepEqual(
      matches.map((match) => match.line),
      [
        '".claude/a.json" (added)',
        '".codex/hooks.json" (modified)',
        '".winch/setup.yaml" (removed)',
        '".github/workflows/x.yml" (renamed, from "notes/x.yml")',
        '"notes/settings.json" (renamed, from ".claude/settings.json")',
        '".claude" (added)',
      ],
    );
  });
});

describe("names chosen by someone else", () => {
  const hostile = [
    "templates/a\nb.yml",
    '.claude/"quoted" name',
    ".claude/-rf --force",
    ".claude/`whoami`.md",
    ".claude/@octocat ping",
    ".claude/::error::forged",
    ".claude/‮txt.exe",
    ".claude/back\\slash",
    ".claude/%0Aencoded",
  ];

  it("quotes every name as one line of printable ASCII", () => {
    assert.equal(quote("templates/a\nb.yml"), '"templates/a\\u{a}b.yml"');
    assert.equal(quote('a "b"'), '"a \\"b\\""');
    assert.equal(quote("a\\b"), '"a\\\\b"');
    assert.equal(quote("x‮y"), '"x\\u{202e}y"');
    for (const name of hostile) {
      assert.match(quote(name), /^"[\x20-\x7e]*"$/);
    }
  });

  it("logs each refused name on a line of its own that no workflow command can start", async () => {
    const { plan, lines } = await runGuard(
      world({
        files: hostile.map((name) => file(name, "added")),
        ...APP_PULL,
      }),
    );
    assert.equal(plan, null);
    for (const name of hostile) {
      assert.ok(
        lines.includes(`  ${quote(name)} (added)`),
        `${quote(name)} in ${lines.join("\n")}`,
      );
    }
    for (const line of lines) {
      assert.ok(!line.includes("\n") && !line.includes("\r"), line);
      if (line.startsWith("::"))
        assert.match(line, /^::error::approve refused/);
    }
  });

  it("puts every name of an allowed approval inside the code block of the body, where nothing is markup", async () => {
    const { plan } = await runGuard(
      world({ files: hostile.map((name) => file(name, "added")) }),
      { approveOwnerReserved: "true" },
    );
    assert.ok(plan !== null);
    const lines = plan.body.split("\n");
    const open = lines.indexOf("```text");
    const close = lines.indexOf("```", open);
    assert.ok(open === 2 && close > open, plan.body);
    const listed = lines.slice(open + 1, close);
    assert.deepEqual(
      listed,
      hostile.map((name) => `${quote(name)} (added)`),
    );
    for (const line of listed) assert.match(line, /^"[\x20-\x7e]*$/);
    const outside = [...lines.slice(0, open), ...lines.slice(close + 1)].join(
      "\n",
    );
    assert.ok(!outside.includes("@"), outside);
  });
});

describe("approve of a pull request that is not the owner's own", () => {
  it("is refused before any review is submitted, and the log names every matched file", async () => {
    const { plan, log, lines, github } = await runGuard(
      world({
        files: [
          file(".github/workflows/x.yml", "added"),
          file("src/main.ts"),
          file(".claude/settings.json"),
        ],
        ...APP_PULL,
      }),
    );
    assert.equal(plan, null);
    assert.match(
      log,
      /^::error::approve refused for pull request #7: it changes owner-reserved paths or the package version and is not the repository owner's own$/m,
    );
    assert.match(
      log,
      /its author "winch-author-lab" is not the repository owner "acme-owner"/,
    );
    assert.ok(lines.includes('  ".github/workflows/x.yml" (added)'));
    assert.ok(lines.includes('  ".claude/settings.json" (modified)'));
    assert.ok(!log.includes("src/main.ts"));
    assertNoReview(github.keys());
  });

  it("is approved when it changes an item folder and source code", async () => {
    const { plan, log } = await runGuard(
      world({
        files: [
          file(".winch/items/42-x/plan.md", "added"),
          file(".winch/items/42-x/requirements.md"),
          file("src/main.ts"),
        ],
        ...APP_PULL,
      }),
    );
    assert.deepEqual(plan, { event: "APPROVE", body: "Looks right." });
    assert.match(log, /none of the 3 changed files is owner-reserved/);
  });

  it("is refused when it also changes the setup or the program under .winch/", async () => {
    for (const name of [".winch/setup.yaml", ".winch/bin/winch.js"]) {
      const { plan, log, lines, github } = await runGuard(
        world({
          files: [
            file(".winch/items/42-x/plan.md", "added"),
            file("src/main.ts"),
            file(name),
          ],
          ...APP_PULL,
        }),
      );
      assert.equal(plan, null, name);
      assert.match(
        log,
        /^::error::approve refused for pull request #7: it changes owner-reserved paths or the package version and is not the repository owner's own$/m,
      );
      assert.ok(lines.includes(`  ${quote(name)} (modified)`), name);
      assert.ok(!log.includes(".winch/items/42-x/plan.md"), log);
      assertNoReview(github.keys());
    }
  });

  it("is refused for every reserved path of the list", async () => {
    for (const entry of OWNER_RESERVED) {
      const name = entry.endsWith("/") ? `${entry}file` : entry;
      const { plan, lines } = await runGuard(
        world({ files: [file(name)], ...APP_PULL }),
      );
      assert.equal(plan, null, name);
      assert.ok(lines.includes(`  ${quote(name)} (modified)`), name);
    }
  });

  it("is refused when the owner's pull request branch received a push from anyone else", async () => {
    const { plan, log } = await runGuard(
      world({
        files: [file(".codex/hooks.json")],
        activities: [
          activity(OWNER, SHA),
          activity(APP, MOVED),
          activity(OWNER, TIP, "branch_creation"),
        ],
      }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(
      log,
      /its branch "owner\/7-guards" received a push from "winch-author-lab\[bot\]"/,
    );
    assert.match(
      log,
      /approve-owner-reserved applies only to the owner's own pull request/,
    );
  });

  it("is refused when the owner opened it on a branch the author app created", async () => {
    const { plan, log } = await runGuard(
      world({
        files: [file(".winch/setup.yaml")],
        activities: [
          activity(OWNER, SHA),
          activity(APP, TIP, "branch_creation"),
        ],
      }),
    );
    assert.equal(plan, null);
    assert.match(log, /received a push from "winch-author-lab\[bot\]"/);
  });

  it("is refused when the author has the owner's login but is not a user", async () => {
    const { plan, log } = await runGuard(
      world({ files: [file(".claude/x")], authorType: "Bot" }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(
      log,
      /its author "acme-owner" is of type "Bot", not the user who owns the repository/,
    );
  });

  it("is refused when the head lives in another repository", async () => {
    const { plan, log, github } = await runGuard(
      world({ files: [file(".claude/x")], headRepo: "someone/widgets" }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(log, /its head branch lives in "someone\/widgets"/);
    assert.ok(!github.keys().includes(ACTIVITY));
  });

  it("follows every page of the activity list", async () => {
    const next = `${API}/repos/${REPO}/activity?ref=x,y&after=cursor`;
    const { plan, log } = await runGuard(
      world({
        files: [file(".claude/x")],
        extra: {
          [ACTIVITY]: {
            body: [activity(OWNER, SHA)],
            headers: { link: `<${next}>; rel="next"` },
          },
          [`GET /repos/${REPO}/activity?ref=x,y&after=cursor`]: {
            body: [activity(APP, TIP, "branch_creation")],
          },
        },
      }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(log, /received a push from "winch-author-lab\[bot\]"/);
  });
});

describe("the package version", () => {
  const raw = (sha: string) =>
    `GET /repos/${REPO}/contents/package.json?ref=${sha}`;
  const pkg = (version: string) => ({
    text: JSON.stringify({ name: "winch-cli", version }),
  });

  it("refuses a change of package.json's version in a pull request that is not the owner's own", async () => {
    const { plan, lines } = await runGuard(
      world({
        files: [file("package.json")],
        ...APP_PULL,
        extra: {
          [raw(MERGE_BASE)]: pkg("0.0.1-rc.1"),
          [raw(SHA)]: pkg("0.0.1"),
        },
      }),
    );
    assert.equal(plan, null);
    assert.ok(
      lines.includes('  "package.json" (version "0.0.1-rc.1" -> "0.0.1")'),
      lines.join("\n"),
    );
  });

  it("does not count a change of package.json that keeps the version", async () => {
    const { plan } = await runGuard(
      world({
        files: [file("package.json")],
        ...APP_PULL,
        extra: {
          [raw(MERGE_BASE)]: pkg("0.0.1-rc.1"),
          [raw(SHA)]: {
            text: JSON.stringify({
              name: "winch-cli",
              version: "0.0.1-rc.1",
              x: 1,
            }),
          },
        },
      }),
    );
    assert.deepEqual(plan, { event: "APPROVE", body: "Looks right." });
  });

  it("counts a removed package.json as a version change", async () => {
    const { plan, lines } = await runGuard(
      world({
        files: [file("package.json", "removed")],
        ...APP_PULL,
        extra: {
          [raw(MERGE_BASE)]: pkg("0.0.1"),
          [TREE]: tree(null),
        },
      }),
    );
    assert.equal(plan, null);
    assert.ok(lines.includes('  "package.json" (version "0.0.1" -> absent)'));
  });

  it("counts package.json renamed away as a version change", async () => {
    const { plan, lines } = await runGuard(
      world({
        files: [file("package.jsonc", "renamed", "package.json")],
        ...APP_PULL,
        extra: {
          [raw(MERGE_BASE)]: pkg("0.0.1"),
          [TREE]: tree(null),
        },
      }),
    );
    assert.equal(plan, null);
    assert.ok(lines.includes('  "package.json" (version "0.0.1" -> absent)'));
  });

  it("counts package.json replaced by a link, whatever the link's target holds", async () => {
    const { plan, lines, github } = await runGuard(
      world({
        files: [file("package.json", "changed")],
        ...APP_PULL,
        extra: {
          [raw(MERGE_BASE)]: pkg("0.0.1"),
          [raw(SHA)]: pkg("0.0.1"),
          [TREE]: tree("120000"),
        },
      }),
    );
    assert.equal(plan, null);
    assert.ok(
      lines.includes(
        '  "package.json" (not a regular file at the head: mode "120000")',
      ),
      lines.join("\n"),
    );
    assert.ok(!github.keys().includes(raw(SHA)));
  });

  it("refuses when the root tree is cut short or does not say, and names which", async () => {
    for (const [answer, words] of [
      [{ truncated: true, tree: [] }, "is cut short"],
      [{ tree: [] }, "does not say whether it is cut short"],
    ] as const) {
      const { plan, log, lines } = await runGuard(
        world({
          files: [file("package.json"), file(".winch/setup.yaml")],
          extra: {
            [raw(MERGE_BASE)]: pkg("0.0.1"),
            [raw(SHA)]: pkg("0.0.1"),
            [TREE]: { body: answer },
          },
        }),
      );
      assert.equal(plan, null);
      assert.match(
        log,
        new RegExp(
          `^::error::approve refused for pull request #7: the guard could not read the package version: the root tree of ${SHA} ${words}$`,
          "m",
        ),
      );
      assert.ok(lines.includes('  ".winch/setup.yaml" (modified)'));
    }
  });

  it("refuses when package.json at the head does not parse, and still names the reserved files", async () => {
    const { plan, log, lines } = await runGuard(
      world({
        files: [file("package.json"), file(".winch/setup.yaml")],
        extra: {
          [raw(MERGE_BASE)]: pkg("0.0.1"),
          [raw(SHA)]: { text: "{ not json" },
        },
      }),
    );
    assert.equal(plan, null);
    assert.match(
      log,
      new RegExp(
        `^::error::approve refused for pull request #7: the guard could not read the package version: package\\.json at ${SHA} does not parse as JSON$`,
        "m",
      ),
    );
    assert.ok(lines.includes('  ".winch/setup.yaml" (modified)'));
  });
});

describe("what the guard cannot read", () => {
  it("refuses when the comparison cannot be read", async () => {
    const { plan, log } = await runGuard(
      world({
        files: [],
        extra: { [COMPARE]: { status: 500, body: { message: "boom" } } },
      }),
    );
    assert.equal(plan, null);
    assert.match(
      log,
      /approve refused for pull request #7: the guard could not read what it needs: GitHub answered 500/,
    );
  });

  it("refuses a file list as long as the comparison can list", async () => {
    const files = Array.from({ length: COMPARE_FILE_LIMIT }, (_, n) =>
      file(`src/f${n}.ts`),
    );
    const { plan, log } = await runGuard(world({ files }));
    assert.equal(plan, null);
    assert.match(
      log,
      /changes 300 or more files, and the comparison lists at most 300/,
    );
  });

  it("refuses when a page of the activity list fails, and still names the matched file", async () => {
    const next = `${API}/repos/${REPO}/activity?page=2`;
    const { plan, log, lines } = await runGuard(
      world({
        files: [file(".claude/x")],
        extra: {
          [ACTIVITY]: {
            body: [activity(OWNER, SHA)],
            headers: { link: `<${next}>; rel="next"` },
          },
        },
      }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(
      log,
      /^::error::approve refused for pull request #7: it changes owner-reserved paths or the package version, and the guard could not read whose pull request it is: GitHub answered 500 to GET https:\/\/api\.github\.com\/repos\/acme\/widgets\/activity\?page=2/m,
    );
    assert.ok(lines.includes('  ".claude/x" (modified)'));
  });

  it("refuses when the activity list does not show the push of the head yet", async () => {
    const { plan, log, lines } = await runGuard(
      world({
        files: [file(".claude/x")],
        activities: [activity(OWNER, TIP, "branch_creation")],
      }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(log, new RegExp(`does not show who pushed ${SHA}`));
    assert.ok(lines.includes('  ".claude/x" (modified)'));
  });

  it("takes the next page from the Link headers GitHub sends", () => {
    // Measured on GET /activity of this repository with per_page=1 (cursors shortened).
    const page = `${API}/repositories/1474367074/activity?ref=refs%2Fheads%2Fowner%2F7-review-guards&per_page=1`;
    assert.equal(
      nextLink(`<${page}&after=Y3Vy1>; rel="next"`),
      `${page}&after=Y3Vy1`,
    );
    assert.equal(
      nextLink(
        `<${page}&after=Y3Vy2>; rel="next", <${page}&before=Y3Vy1>; rel="prev"`,
      ),
      `${page}&after=Y3Vy2`,
    );
    assert.equal(nextLink(`<${page}&before=Y3Vy1>; rel="prev"`), null);
    assert.equal(
      nextLink(`<${API}/a?ref=x,y>; rel="next"`),
      `${API}/a?ref=x,y`,
    );
    assert.equal(nextLink(null), null);
  });

  it("refuses every other Link header instead of guessing a next page", () => {
    for (const header of [
      `<${API}/activity?page=3>; rel="last", ${API}/activity?page=2; rel="next"`,
      `<${API}/activity?page=3>; title="x; rel=next"; rel="last", <${API}/activity?page=2>; rel="next"`,
      `<${API}/activity?page=2>; rel=next`,
      `<${API}/activity?page=2>; rel="next"; title="older"`,
      `<${API}/activity?page=2>; rel="next", <${API}/activity?page=4>; rel="next"`,
      `<${API}/activity?page=2>;rel="next"`,
      "",
    ]) {
      assert.throws(
        () => nextLink(header),
        (error: unknown) =>
          error instanceof Error &&
          /the Link header (is not a list of <URL>; rel="word" values|names two next pages)/.test(
            error.message,
          ),
        header,
      );
    }
  });

  it("refuses when the Link header names a next page it cannot take apart", async () => {
    const { plan, log, lines } = await runGuard(
      world({
        files: [file(".claude/x")],
        extra: {
          [ACTIVITY]: {
            body: [activity(OWNER, SHA)],
            headers: {
              link: `${API}/repos/${REPO}/activity?after=c; rel="next"`,
            },
          },
        },
      }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(
      log,
      /could not read whose pull request it is: the Link header is not a list of <URL>; rel="word" values/,
    );
    assert.ok(lines.includes('  ".claude/x" (modified)'));
  });

  it("sends the token to no address but GitHub's API", async () => {
    const { plan, log } = await runGuard(
      world({
        files: [file(".claude/x")],
        extra: {
          [ACTIVITY]: {
            body: [activity(OWNER, SHA)],
            headers: { link: '<https://evil.example/x>; rel="next"' },
          },
        },
      }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(
      log,
      /refused to send the token to "https:\/\/evil\.example\/x"/,
    );
  });
});

describe("the owner's own pull request", () => {
  const files = [
    file(".github/workflows/review.yml"),
    file("templates/winch.yml", "added"),
  ];

  it("is refused without the input, and the log names every matched file", async () => {
    const { plan, log, lines, github } = await runGuard(world({ files }));
    assert.equal(plan, null);
    assert.match(
      log,
      /^::error::approve refused for pull request #7: the owner's own pull request changes owner-reserved paths or the package version; start the run with approve-owner-reserved set to approve it$/m,
    );
    assert.ok(lines.includes('  ".github/workflows/review.yml" (modified)'));
    assert.ok(lines.includes('  "templates/winch.yml" (added)'));
    assertNoReview(github.keys());
  });

  it("is approved with the input, and the body lists every matched file", async () => {
    const { plan } = await runGuard(world({ files }), {
      approveOwnerReserved: "true",
    });
    assert.deepEqual(plan, {
      event: "APPROVE",
      body: [
        `Approved with \`${OWNER_INPUT}\`. Owner-reserved paths and package version changes in this pull request (2), each name in double quotes with escapes:`,
        "",
        "```text",
        '".github/workflows/review.yml" (modified)',
        '"templates/winch.yml" (added)',
        "```",
        "",
        "Looks right.",
      ].join("\n"),
    });
  });

  it("puts the list before the given body, so the body cannot hide it", async () => {
    const block = [
      `Approved with \`${OWNER_INPUT}\`. Owner-reserved paths and package version changes in this pull request (2), each name in double quotes with escapes:`,
      "",
      "```text",
      '".github/workflows/review.yml" (modified)',
      '"templates/winch.yml" (added)',
      "```",
      "",
    ].join("\n");
    for (const body of [
      "<!-- hidden from here on",
      "```\nopen fence",
      "<details>",
    ]) {
      const { plan } = await runGuard(world({ files }), {
        approveOwnerReserved: "true",
        body,
      });
      assert.equal(plan?.body, `${block}\n${body}`);
    }
  });

  it("is refused without the input when the input is empty", async () => {
    const { plan, log } = await runGuard(world({ files }), {
      approveOwnerReserved: "",
    });
    assert.equal(plan, null);
    assert.match(
      log,
      /start the run with approve-owner-reserved set to approve it/,
    );
  });

  it("is refused with the input when it targets a branch other than the default branch", async () => {
    const { plan, log, github } = await runGuard(
      world({ files, baseRef: "release" }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(
      log,
      /^::error::approve refused for pull request #7: it targets "release" of "acme\/widgets", not the default branch "main"/m,
    );
    assertNoReview(github.keys());
  });

  it("is refused with the input in a run someone else started", async () => {
    for (const who of [{ actor: "someone" }, { triggeringActor: "someone" }]) {
      const { plan, log } = await runGuard(world({ files }), {
        approveOwnerReserved: "true",
        ...who,
      });
      assert.equal(plan, null);
      assert.match(
        log,
        /approve-owner-reserved counts only in a run the repository owner started/,
      );
    }
  });
});

describe("unguarded verdicts", () => {
  it("approves a pull request with no match as before, whoever wrote it", async () => {
    const { plan, log } = await runGuard(
      world({
        files: [file("src/main.ts"), file("docs/x.md", "added")],
        ...APP_PULL,
      }),
    );
    assert.deepEqual(plan, { event: "APPROVE", body: "Looks right." });
    assert.match(log, /none of the 2 changed files is owner-reserved/);
  });

  it("refuses to approve a pull request with no match that targets another branch", async () => {
    const { plan, log } = await runGuard(
      world({ files: [file("src/main.ts")], ...APP_PULL, baseRef: "app/base" }),
    );
    assert.equal(plan, null);
    assert.match(
      log,
      /it targets "app\/base" of "acme\/widgets", not the default branch "main"/,
    );
  });

  it("never refuses request-changes, even when nothing beyond the pull request can be read", async () => {
    const { plan, github } = await runGuard(
      { [PULL]: pull(APP_PULL) },
      { verdict: "request-changes" },
    );
    assert.deepEqual(plan, { event: "REQUEST_CHANGES", body: "Looks right." });
    assert.deepEqual(github.keys(), [PULL]);
  });

  it("still refuses a sha that is not the head, as before", async () => {
    const { plan, log } = await runGuard(
      { [PULL]: pull({ head: MOVED }) },
      { verdict: "request-changes" },
    );
    assert.equal(plan, null);
    assert.match(
      log,
      new RegExp(`sha ${SHA} is not the head of pull request #7`),
    );
  });
});

describe("the conditions of an approve (#99)", () => {
  const ordinary = { files: [file("src/main.ts")], ...APP_PULL };
  const withRoutes = (extra: Routes) => world({ ...ordinary, extra });

  it("refuses an older commit of the branch, which is not its head", async () => {
    const { plan, log, github } = await runGuard(
      world({ ...ordinary, head: MOVED }),
    );
    assert.equal(plan, null);
    assert.match(
      log,
      new RegExp(
        `^::error::sha ${SHA} is not the head of pull request #7 \\(head is "${MOVED}"\\)$`,
        "m",
      ),
    );
    assert.deepEqual(github.keys(), [PULL]);
  });

  it("approves an ordinary pull request whose head is not behind and whose required checks are success", async () => {
    const { plan, log, github } = await runGuard(world(ordinary));
    assert.deepEqual(plan, { event: "APPROVE", body: "Looks right." });
    assert.match(
      log,
      new RegExp(`^head ${SHA} is not behind "main" at ${TIP}$`, "m"),
    );
    assert.match(
      log,
      new RegExp(
        `^every required check is success on ${SHA}: "check" of app ${ACTIONS_APP}, "guards"$`,
        "m",
      ),
    );
    assertNoReview(github.keys());
  });

  it("refuses a head behind the default branch, before any check is read", async () => {
    const { plan, log, github } = await runGuard(
      withRoutes({
        [COMPARE]: {
          body: {
            merge_base_commit: { sha: MERGE_BASE },
            behind_by: 1,
            files: [file("src/main.ts")],
          },
        },
      }),
    );
    assert.equal(plan, null);
    assert.match(
      log,
      new RegExp(
        `^::error::approve refused for pull request #7: its head ${SHA} is 1 commit behind "main" at ${TIP}$`,
        "m",
      ),
    );
    assert.ok(!github.keys().some((key) => key.includes("/check-runs?")));
    assertNoReview(github.keys());
  });

  it("refuses when the comparison gives no count of commits behind", async () => {
    for (const behind of [undefined, null, "0", -1, 1.5]) {
      const { plan, log } = await runGuard(
        withRoutes({
          [COMPARE]: {
            body: {
              merge_base_commit: { sha: MERGE_BASE },
              behind_by: behind,
              files: [file("src/main.ts")],
            },
          },
        }),
      );
      assert.equal(plan, null, String(behind));
      assert.match(log, /gives no count of commits behind/, String(behind));
    }
  });

  it("refuses a required check that did not conclude success, and names it", async () => {
    const cases: [Partial<Parameters<typeof checkRun>[1]>, string][] = [
      [{ conclusion: "failure" }, 'check run concluded "failure"'],
      [{ conclusion: "cancelled" }, 'check run concluded "cancelled"'],
      [{ conclusion: "skipped" }, 'check run concluded "skipped"'],
      [{ conclusion: "neutral" }, 'check run concluded "neutral"'],
      [{ conclusion: "timed_out" }, 'check run concluded "timed_out"'],
      [
        { conclusion: "action_required" },
        'check run concluded "action_required"',
      ],
      [{ status: "in_progress", conclusion: null }, 'check run "in_progress"'],
      [{ status: "queued", conclusion: null }, 'check run "queued"'],
    ];
    for (const [options, seen] of cases) {
      const { plan, log, github } = await runGuard(
        withRoutes({
          [checkRunsKey("check", ACTIONS_APP)]: checkRuns(
            checkRun("check", options),
          ),
        }),
      );
      assert.equal(plan, null, seen);
      assert.match(
        log,
        new RegExp(
          `^::error::approve refused for pull request #7: not every required check is success on ${SHA}$`,
          "m",
        ),
      );
      assert.ok(
        log.includes(`  "check" of app ${ACTIONS_APP}: ${seen}`),
        `${seen}\n${log}`,
      );
      assertNoReview(github.keys());
    }
  });

  it("refuses when one of two runs of a required check is red", async () => {
    const { plan, log } = await runGuard(
      withRoutes({
        [checkRunsKey("check", ACTIONS_APP)]: checkRuns(
          checkRun("check"),
          checkRun("check", { conclusion: "failure" }),
        ),
      }),
    );
    assert.equal(plan, null);
    assert.ok(log.includes('check run concluded "failure"'));
  });

  it("refuses a required check that has no run on the sha", async () => {
    const { plan, log } = await runGuard(
      withRoutes({ [checkRunsKey("check", ACTIONS_APP)]: checkRuns() }),
    );
    assert.equal(plan, null);
    assert.ok(
      log.includes(`  "check" of app ${ACTIONS_APP}: no check run on ${SHA}`),
      log,
    );
  });

  it("refuses a red check the ruleset requires while the protection's check is green", async () => {
    const { plan, log } = await runGuard(
      withRoutes({
        [checkRunsKey("guards")]: checkRuns(
          checkRun("guards", { conclusion: "failure" }),
        ),
      }),
    );
    assert.equal(plan, null);
    assert.ok(log.includes('  "guards": check run concluded "failure"'), log);
  });

  it("refuses a run of another app under the required name", async () => {
    const { plan, log } = await runGuard(
      withRoutes({
        [checkRunsKey("check", ACTIONS_APP)]: checkRuns(
          checkRun("check", { app: 99 }),
        ),
      }),
    );
    assert.equal(plan, null);
    assert.ok(
      log.includes(`  "check" of app ${ACTIONS_APP}: a check run of app "99"`),
      log,
    );
  });

  it("refuses a run that GitHub lists for another commit", async () => {
    const { plan, log } = await runGuard(
      withRoutes({
        [checkRunsKey("guards")]: checkRuns(
          checkRun("guards", { head: MOVED }),
        ),
      }),
    );
    assert.equal(plan, null);
    assert.ok(log.includes(`  "guards": a check run for "${MOVED}"`), log);
  });

  it("takes a commit status for a required check no app is named for and that has no run", async () => {
    const status = (state: string) => ({
      body: {
        sha: SHA,
        total_count: 1,
        statuses: [{ context: "guards", state }],
      },
    });
    const pending = await runGuard(
      withRoutes({
        [checkRunsKey("guards")]: checkRuns(),
        [STATUS]: status("pending"),
      }),
    );
    assert.equal(pending.plan, null);
    assert.ok(
      pending.log.includes('  "guards": status "pending"'),
      pending.log,
    );
    const missing = await runGuard(
      withRoutes({
        [checkRunsKey("guards")]: checkRuns(),
        [STATUS]: { body: { sha: SHA, total_count: 0, statuses: [] } },
      }),
    );
    assert.equal(missing.plan, null);
    assert.ok(
      missing.log.includes(`  "guards": no check run and no status on ${SHA}`),
      missing.log,
    );
    const success = await runGuard(
      withRoutes({
        [checkRunsKey("guards")]: checkRuns(),
        [STATUS]: status("success"),
      }),
    );
    assert.deepEqual(success.plan, { event: "APPROVE", body: "Looks right." });
  });

  it("refuses when the required checks or their runs cannot be read", async () => {
    const cases: [Routes, RegExp][] = [
      [
        { [checkRunsKey("check", ACTIONS_APP)]: { status: 403, body: {} } },
        /GitHub answered 403 to GET .*\/check-runs\?/,
      ],
      [
        { [RULES]: { status: 403, body: {} } },
        /GitHub answered 403 to GET .*\/rules\/branches\/main/,
      ],
      [
        {
          [checkRunsKey("guards")]: checkRuns(),
          [STATUS]: { status: 403, body: {} },
        },
        /GitHub answered 403 to GET .*\/status\?per_page=100/,
      ],
      [
        {
          [checkRunsKey("check", ACTIONS_APP)]: {
            body: { total_count: 101, check_runs: [checkRun("check")] },
          },
        },
        /has 101 check runs "check" of app 15368 and the answer lists 1/,
      ],
      [
        {
          [BRANCH_MAIN]: protectedBranch(null),
          [RULES]: { body: [] },
        },
        /branch "main" requires no status check/,
      ],
    ];
    for (const [extra, message] of cases) {
      const { plan, log } = await runGuard(withRoutes(extra));
      assert.equal(plan, null, String(message));
      assert.match(
        log,
        /^::error::approve refused for pull request #7: the guard could not read what it needs: /m,
      );
      assert.match(log, message);
    }
  });

  it("reads the check runs and statuses with the job token, and everything else with the reviewer token", async () => {
    const routes = withRoutes({
      [checkRunsKey("guards")]: checkRuns(),
      [STATUS]: {
        body: {
          sha: SHA,
          total_count: 1,
          statuses: [{ context: "guards", state: "success" }],
        },
      },
    });
    const seen: [string, string][] = [];
    const fetch: Fetch = async (url, init) => {
      const key = `${init.method} ${url.slice(API.length)}`;
      seen.push([key, init.headers.authorization ?? ""]);
      const reply = routes[key] as Reply | undefined;
      return new Response(JSON.stringify(reply?.body ?? null), {
        status: reply === undefined ? 500 : 200,
      });
    };
    const plan = await guard(
      env({ token: "reviewer-token", checksToken: "job-token" }),
      fetch,
      () => undefined,
    );
    assert.deepEqual(plan, { event: "APPROVE", body: "Looks right." });
    const byJob = (key: string) =>
      key.includes("/check-runs?") || key === STATUS;
    assert.ok(
      seen.filter(([key]) => byJob(key)).length === 3,
      JSON.stringify(seen),
    );
    for (const [key, authorization] of seen) {
      assert.equal(
        authorization,
        byJob(key) ? "Bearer job-token" : "Bearer reviewer-token",
        key,
      );
    }
  });

  it("refuses an approve without the job token before any read, and still submits request-changes", async () => {
    const refused = await runGuard(world(ordinary), { checksToken: "" });
    assert.equal(refused.plan, null);
    assert.match(
      refused.log,
      /^::error::the token that reads the check runs and commit statuses is empty, so an approval cannot be checked$/m,
    );
    assert.deepEqual(refused.github.keys(), []);
    const changes = await runGuard(world(ordinary), {
      checksToken: "",
      verdict: "request-changes",
    });
    assert.deepEqual(changes.plan, {
      event: "REQUEST_CHANGES",
      body: "Looks right.",
    });
  });

  it("never refuses request-changes for a red check or a head behind", async () => {
    const { plan, github } = await runGuard(
      withRoutes({
        [COMPARE]: {
          body: {
            merge_base_commit: { sha: MERGE_BASE },
            behind_by: 3,
            files: [file("src/main.ts")],
          },
        },
        [checkRunsKey("check", ACTIONS_APP)]: checkRuns(
          checkRun("check", { conclusion: "failure" }),
        ),
      }),
      { verdict: "request-changes" },
    );
    assert.deepEqual(plan, { event: "REQUEST_CHANGES", body: "Looks right." });
    assert.deepEqual(github.keys(), [PULL]);
  });

  it("holds for the owner's own pull request with the input too", async () => {
    const { plan, log } = await runGuard(
      world({
        files: [file(".github/workflows/review.yml")],
        extra: {
          [checkRunsKey("check", ACTIONS_APP)]: checkRuns(
            checkRun("check", { conclusion: "failure" }),
          ),
        },
      }),
      { approveOwnerReserved: "true" },
    );
    assert.equal(plan, null);
    assert.match(log, /not every required check is success/);
  });

  it("refuses when the answer for a protected branch shows no required checks of its protection (review 1, finding 1)", async () => {
    const redCheck = {
      [checkRunsKey("check", ACTIONS_APP)]: checkRuns(
        checkRun("check", { conclusion: "failure" }),
      ),
      [checkRunsKey("check")]: checkRuns(
        checkRun("check", { conclusion: "failure" }),
      ),
    };
    const cases: [unknown, RegExp][] = [
      [
        { commit: { sha: TIP }, protected: true },
        /the answer for branch "main" does not show the required checks of its protection/,
      ],
      [
        {
          commit: { sha: TIP },
          protected: true,
          protection: { enabled: true },
        },
        /the answer for branch "main" does not show the required checks of its protection/,
      ],
      [
        {
          commit: { sha: TIP },
          protected: true,
          protection: {
            enabled: true,
            required_status_checks: { checks: [], contexts: ["check"] },
          },
        },
        /the branch protection requires "check", which its list of checks does not name/,
      ],
    ];
    for (const [branch, message] of cases) {
      const { plan, log } = await runGuard(
        withRoutes({ ...redCheck, [BRANCH_MAIN]: { body: branch } }),
      );
      assert.equal(plan, null, JSON.stringify(branch));
      assert.match(
        log,
        /^::error::approve refused for pull request #7: the guard could not read what it needs: /m,
      );
      assert.match(log, message);
    }
  });

  it("holds a ruleset's required check to the app the ruleset names (review 1, finding 2)", async () => {
    const { plan, log } = await runGuard(
      withRoutes({
        [RULES]: branchRules([{ context: "guards", integration_id: 999 }]),
        [checkRunsKey("guards", 999)]: checkRuns(checkRun("guards")),
      }),
    );
    assert.equal(plan, null);
    assert.ok(
      log.includes(
        `  "guards" of app 999: a check run of app "${ACTIONS_APP}"`,
      ),
      log,
    );
  });

  it("refuses a combined status that answers for another commit (review 1, finding 7)", async () => {
    const { plan, log } = await runGuard(
      withRoutes({
        [checkRunsKey("guards")]: checkRuns(),
        [STATUS]: {
          body: {
            sha: MOVED,
            total_count: 1,
            statuses: [{ context: "guards", state: "success" }],
          },
        },
      }),
    );
    assert.equal(plan, null);
    assert.match(
      log,
      new RegExp(`the statuses asked for ${SHA} are for "${MOVED}"`),
    );
  });
});

describe("a head that moves while the review is submitted", () => {
  const approve: Plan = { event: "APPROVE", body: "ok" };
  const submitted = {
    body: { id: 99, state: "APPROVED", commit_id: SHA },
  };

  async function runSubmit(routes: Routes, plan = approve) {
    const github = stub({
      [REPOSITORY]: { body: { default_branch: "main" } },
      ...routes,
    });
    const lines: string[] = [];
    const ok = await submit(env(), plan, github.fetch, (line) =>
      lines.push(line),
    );
    return { ok, log: lines.join("\n"), github };
  }

  it("submits the planned review on the sha and succeeds when the head stayed", async () => {
    const { ok, github } = await runSubmit({
      [PULL]: pull(),
      [REVIEWS]: submitted,
    });
    assert.equal(ok, true);
    assert.deepEqual(github.keys(), [REPOSITORY, PULL, REVIEWS, PULL]);
    assert.deepEqual(github.calls[2]?.body, {
      commit_id: SHA,
      event: "APPROVE",
      body: "ok",
    });
  });

  it("dismisses the approval it submitted and fails", async () => {
    const { ok, log, github } = await runSubmit({
      [PULL]: [pull(), pull({ head: MOVED })],
      [REVIEWS]: submitted,
      [DISMISS]: { body: { id: 99, state: "DISMISSED" } },
    });
    assert.equal(ok, false);
    assert.deepEqual(github.keys(), [REPOSITORY, PULL, REVIEWS, PULL, DISMISS]);
    assert.match(
      log,
      new RegExp(
        `^::error::after the approval on ${SHA} was submitted, pull request #7 changed: its head is "${MOVED}", not ${SHA}; approval 99 dismissed$`,
        "m",
      ),
    );
    assert.deepEqual(github.calls[4]?.body, {
      message: `After this approval on ${SHA} was submitted, its head moved. The guard did not look at the pull request as it is now.`,
      event: "DISMISS",
    });
  });

  it("dismisses the approval when the pull request was pointed away from the default branch after it", async () => {
    const { ok, log, github } = await runSubmit({
      [PULL]: [pull(), pull({ baseRef: "@octocat/base" })],
      [REVIEWS]: submitted,
      [DISMISS]: { body: { id: 99, state: "DISMISSED" } },
    });
    assert.equal(ok, false);
    assert.match(
      log,
      /changed: it targets "@octocat\/base" of "acme\/widgets", not the default branch "main"; approval 99 dismissed/,
    );
    const dismissal = github.calls.find((call) => call.key === DISMISS);
    assert.deepEqual(dismissal?.body, {
      message: `After this approval on ${SHA} was submitted, it no longer targets the default branch. The guard did not look at the pull request as it is now.`,
      event: "DISMISS",
    });
  });

  it("says that the default branch could not be read, and submits nothing", async () => {
    const { ok, log, github } = await runSubmit({
      [REPOSITORY]: { status: 502, body: { message: "Bad Gateway" } },
      [PULL]: pull(),
    });
    assert.equal(ok, false);
    assert.deepEqual(github.keys(), [REPOSITORY]);
    assert.match(
      log,
      /^::error::could not read the default branch of "acme\/widgets": GitHub answered 502 .*; nothing submitted$/m,
    );
  });

  it("submits nothing when the pull request targets another branch by the time of the submission", async () => {
    const { ok, log, github } = await runSubmit({
      [PULL]: pull({ baseRef: "app/base" }),
    });
    assert.equal(ok, false);
    assert.deepEqual(github.keys(), [REPOSITORY, PULL]);
    assert.match(
      log,
      /now targets "app\/base" of "acme\/widgets", not the default branch "main"; nothing submitted/,
    );
  });

  it("dismisses the approval when the head cannot be read after it", async () => {
    const { ok, github } = await runSubmit({
      [PULL]: [pull(), { status: 502, body: { message: "Bad Gateway" } }],
      [REVIEWS]: submitted,
      [DISMISS]: { body: { id: 99, state: "DISMISSED" } },
    });
    assert.equal(ok, false);
    assert.deepEqual(github.calls.find((call) => call.key === DISMISS)?.body, {
      message: `After this approval on ${SHA} was submitted, it could not be read again. The guard did not look at the pull request as it is now.`,
      event: "DISMISS",
    });
  });

  it("says which approval may still stand when the dismissal fails", async () => {
    const { ok, log } = await runSubmit({
      [PULL]: [pull(), pull({ head: MOVED })],
      [REVIEWS]: submitted,
      [DISMISS]: {
        status: 403,
        body: { message: "Resource not accessible by integration" },
      },
      [REVIEW]: { body: { id: 99, state: "APPROVED" } },
    });
    assert.equal(ok, false);
    assert.match(
      log,
      /dismissing approval 99 failed \(GitHub answered 403 .*\), its state is "APPROVED", so it may still stand: dismiss review 99 by hand on pull request #7/,
    );
  });

  it("reports the approval dismissed when the dismissal fails because GitHub already dismissed it", async () => {
    const { ok, log } = await runSubmit({
      [PULL]: [pull(), pull({ head: MOVED })],
      [REVIEWS]: submitted,
      [DISMISS]: {
        status: 422,
        body: { message: "Can not dismiss a dismissed review" },
      },
      [REVIEW]: { body: { id: 99, state: "DISMISSED" } },
    });
    assert.equal(ok, false);
    assert.match(log, /approval 99 is dismissed/);
  });

  it("leaves a review that requests changes and fails", async () => {
    const { ok, log, github } = await runSubmit(
      {
        [PULL]: [pull(), pull({ head: MOVED })],
        [REVIEWS]: {
          body: { id: 99, state: "CHANGES_REQUESTED", commit_id: SHA },
        },
      },
      { event: "REQUEST_CHANGES", body: "no" },
    );
    assert.equal(ok, false);
    assert.deepEqual(github.keys(), [PULL, REVIEWS, PULL]);
    assert.match(log, /review "99" requests changes on a{40} and stays/);
  });

  it("submits nothing when the head moved before the submission", async () => {
    const { ok, log, github } = await runSubmit({
      [PULL]: pull({ head: MOVED }),
    });
    assert.equal(ok, false);
    assert.deepEqual(github.keys(), [REPOSITORY, PULL]);
    assert.match(log, /nothing submitted/);
  });
});

describe("the command line review.yml runs", () => {
  function variables(dir: string, overrides: Record<string, string> = {}) {
    return {
      RUNNER_TEMP: dir,
      GH_TOKEN: "test-token-not-real",
      CHECKS_TOKEN: "test-token-not-real",
      REPO,
      OWNER,
      ACTOR: OWNER,
      TRIGGERING_ACTOR: OWNER,
      PR: "7",
      SHA,
      VERDICT: "approve",
      BODY: "Looks right.",
      APPROVE_OWNER_RESERVED: "false",
      ...overrides,
    };
  }

  it("fails the guard step on a refusal and leaves no plan for the submit step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "winch-review-"));
    try {
      const github = stub(world({ files: [file(".claude/x")], ...APP_PULL }));
      const lines: string[] = [];
      const code = await main(["guard"], variables(dir), github.fetch, (line) =>
        lines.push(line),
      );
      assert.equal(code, 1);
      assert.ok(!existsSync(join(dir, "review-plan.json")));
      assert.ok(lines.includes('  ".claude/x" (modified)'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("carries the approved body from the guard step to the submit step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "winch-review-"));
    try {
      const routes = world({ files: [file(".claude/x")] });
      routes[REVIEWS] = { body: { id: 99, state: "APPROVED", commit_id: SHA } };
      const github = stub(routes);
      const vars = variables(dir, { APPROVE_OWNER_RESERVED: "true" });
      const noop = () => undefined;
      assert.equal(await main(["guard"], vars, github.fetch, noop), 0);
      const plan = JSON.parse(
        readFileSync(join(dir, "review-plan.json"), "utf8"),
      ) as Plan;
      assert.match(plan.body, /"\.claude\/x" \(modified\)/);
      assert.equal(await main(["submit"], vars, github.fetch, noop), 0);
      const posted = github.calls.find((call) => call.key === REVIEWS);
      assert.deepEqual(posted?.body, {
        commit_id: SHA,
        event: "APPROVE",
        body: plan.body,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const expression = (name: string) => `\${{ ${name} }}`;

describe("review.yml", () => {
  const workflow = parseYaml(
    readFileSync(
      new URL("../.github/workflows/review.yml", import.meta.url),
      "utf8",
    ),
  ) as {
    on: {
      workflow_dispatch: { inputs: Record<string, Record<string, unknown>> };
    };
    permissions: unknown;
    jobs: {
      review: Record<string, unknown> & {
        environment: string;
        permissions: unknown;
        env: Record<string, string>;
        steps: (Record<string, unknown> & {
          id?: string;
          name?: string;
          uses?: string;
          run?: string;
          env?: Record<string, string>;
          with?: Record<string, unknown>;
        })[];
      };
    };
  };
  const job = workflow.jobs.review;

  it("has the owner input, off by default, and hands it to the guard", () => {
    assert.deepEqual(workflow.on.workflow_dispatch.inputs[OWNER_INPUT], {
      description:
        workflow.on.workflow_dispatch.inputs[OWNER_INPUT]?.description,
      required: false,
      type: "boolean",
      default: false,
    });
    assert.equal(
      job.env.APPROVE_OWNER_RESERVED,
      `\${{ inputs.${OWNER_INPUT} }}`,
    );
    assert.equal(job.env.ACTOR, expression("github.actor"));
    assert.equal(
      job.env.TRIGGERING_ACTOR,
      expression("github.triggering_actor"),
    );
    assert.equal(job.env.OWNER, expression("github.repository_owner"));
  });

  it("guards, then submits, from its own commit and with no expression in a run block", () => {
    const runs = job.steps.flatMap((step) =>
      step.run === undefined ? [] : [step.run.trim()],
    );
    assert.deepEqual(runs, [
      "node .github/workflows/review-guard.ts guard",
      "node .github/workflows/review-guard.ts submit",
    ]);
    const checkout = job.steps[0];
    assert.match(checkout?.uses ?? "", /^actions\/checkout@[0-9a-f]{40}$/);
    assert.equal(checkout?.with?.ref, expression("github.sha"));
    assert.equal(checkout?.with?.["persist-credentials"], false);
    assert.equal(job.environment, "reviewer");
    const token = job.steps.find((step) =>
      step.uses?.startsWith("actions/create-github-app-token@"),
    );
    assert.equal(token?.with?.["permission-contents"], "read");
    assert.equal(token?.with?.["permission-pull-requests"], "write");
  });

  it("gives the guard step alone the job token, which reads check runs and statuses, and not the reviewer app (#99)", () => {
    const guarded = job.steps.find(
      (step) =>
        step.run?.trim() === "node .github/workflows/review-guard.ts guard",
    );
    const submitted = job.steps.find(
      (step) =>
        step.run?.trim() === "node .github/workflows/review-guard.ts submit",
    );
    assert.equal(guarded?.env?.CHECKS_TOKEN, expression("github.token"));
    assert.ok(!("CHECKS_TOKEN" in (submitted?.env ?? {})));
    const token = job.steps.find((step) => step.id === "app-token");
    assert.ok(!("permission-checks" in (token?.with ?? {})));
    assert.ok(!("permission-statuses" in (token?.with ?? {})));
  });

  it("cannot be started otherwise, skip a step or run either step without the reviewer token", () => {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(Object.keys(workflow.jobs), ["review"]);
    assert.deepEqual(job.permissions, {
      contents: "read",
      checks: "read",
      statuses: "read",
    });
    for (const part of [job, ...job.steps]) {
      assert.ok(!("if" in part), JSON.stringify(part));
      assert.ok(!("continue-on-error" in part), JSON.stringify(part));
    }
    for (const [name, input] of [
      ["REPO", "github.repository"],
      ["PR", "inputs.pr"],
      ["SHA", "inputs.sha"],
      ["VERDICT", "inputs.verdict"],
      ["BODY", "inputs.body"],
    ] as const) {
      assert.equal(job.env[name], expression(input), name);
    }
    const index = (run: string) =>
      job.steps.findIndex((step) => step.run?.trim() === run);
    const token = job.steps.findIndex((step) => step.id === "app-token");
    const guarded = index("node .github/workflows/review-guard.ts guard");
    const submitted = index("node .github/workflows/review-guard.ts submit");
    assert.ok(token > 0 && token < guarded && guarded < submitted);
    for (const step of [job.steps[guarded], job.steps[submitted]]) {
      assert.equal(
        step?.env?.GH_TOKEN,
        expression("steps.app-token.outputs.token"),
      );
    }
  });
});

describe("the file as review.yml starts it", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const script = ".github/workflows/review-guard.ts";

  function start(
    args: string[],
    variables: Record<string, string>,
    file = script,
    cwd = root,
  ) {
    return spawnSync(process.execPath, [file, ...args], {
      cwd,
      env: variables,
      encoding: "utf8",
      timeout: 60_000,
    });
  }

  it("fails without RUNNER_TEMP", () => {
    const run = start(["guard"], {});
    assert.equal(run.status, 1, run.stderr);
    assert.match(
      run.stdout,
      /^::error::RUNNER_TEMP must name the directory that carries the plan from guard to submit$/m,
    );
  });

  it("refuses a pr that is not a number before any request and leaves no plan", () => {
    const dir = mkdtempSync(join(tmpdir(), "winch-review-"));
    try {
      const run = start(["guard"], { RUNNER_TEMP: dir, PR: "abc" });
      assert.equal(run.status, 1, run.stderr);
      assert.match(
        run.stdout,
        /^::error::pr must be a positive integer, got "abc"$/m,
      );
      assert.ok(!existsSync(join(dir, "review-plan.json")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says the plan is missing when submit runs without one", () => {
    const dir = mkdtempSync(join(tmpdir(), "winch-review-"));
    try {
      const run = start(["submit"], { RUNNER_TEMP: dir });
      assert.equal(run.status, 1, run.stderr);
      assert.match(
        run.stdout,
        /^::error::no plan from the guard step at ".*", so nothing is submitted$/m,
      );
      assert.doesNotMatch(run.stderr, /^\s+at /m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs when it is named by an absolute path through a link", () => {
    const dir = mkdtempSync(join(tmpdir(), "winch-review-"));
    try {
      symlinkSync(join(root, ".github/workflows"), join(dir, "link"), "dir");
      const run = start(
        ["guard"],
        {},
        join(dir, "link", "review-guard.ts"),
        dir,
      );
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stdout, /^::error::RUNNER_TEMP must name/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
