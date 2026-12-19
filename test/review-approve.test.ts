import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  COPIED,
  INPUTS_LIMIT,
  INSTALL_COMMAND,
  INSTALL_DIR,
  INSTALL_SCRIPT,
  INSTALL_SETTINGS,
  main,
  REPOSITORY,
} from "../.github/workflows/review-approve.ts";
import {
  type Fetch,
  isOwnerReserved,
  OWNER_INPUT,
} from "../.github/workflows/review-guard.ts";

const API = "https://api.github.com";
const R = REPOSITORY;
const OWNER = R.split("/")[0] ?? "";
const SHA = "a".repeat(40);
const TIP = "b".repeat(40);
const MERGE_BASE = "c".repeat(40);
const MOVED = "d".repeat(40);
const BRANCH = "winch/7-x";
const TOKEN = "token-marker-not-real";
const ACTIONS_APP = 15368;
const DIR = fileURLToPath(new URL("../.github/workflows", import.meta.url));
const SCRIPT = join(DIR, "review-approve.ts");

const PULL = `GET /repos/${R}/pulls/7`;
const COMPARE = `GET /repos/${R}/compare/${TIP}...${SHA}?per_page=1`;
const DISPATCH = `POST /repos/${R}/actions/workflows/review.yml/dispatches`;
const contents = (name: string) =>
  `GET /repos/${R}/contents/.github/workflows/${name}?ref=main`;
const checkRunsKey = (name: string, app: number | null = null) => {
  const query = new URLSearchParams({
    check_name: name,
    filter: "latest",
    per_page: "100",
  });
  if (app !== null) query.set("app_id", String(app));
  return `GET /repos/${R}/commits/${SHA}/check-runs?${query}`;
};

interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
}
type Routes = Record<string, Reply>;

interface Call {
  key: string;
  authorization: string;
  accept: string;
  body: unknown;
}

function stub(routes: Routes, onCall?: (key: string) => void) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    assert.ok(url.startsWith(`${API}/`), url);
    const key = `${init.method} ${url.slice(API.length)}`;
    calls.push({
      key,
      authorization: init.headers.authorization ?? "",
      accept: init.headers.accept ?? "",
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    onCall?.(key);
    const reply = routes[key];
    if (reply === undefined) {
      return new Response(JSON.stringify({ message: `no stub for ${key}` }), {
        status: 500,
      });
    }
    return new Response(reply.text ?? JSON.stringify(reply.body ?? null), {
      status: reply.status ?? 200,
    });
  };
  return { fetch, calls, keys: () => calls.map((call) => call.key) };
}

const checkRun = (name: string, conclusion = "success") => ({
  name,
  head_sha: SHA,
  status: "completed",
  conclusion,
  app: { id: ACTIONS_APP },
});

const file = (filename: string, status = "modified") => ({ filename, status });

/** GitHub as main stands today, for an ordinary pull request of the author app that nothing refuses. */
function world(
  options: {
    files?: { filename: string; status: string }[];
    author?: string;
    authorType?: string;
    head?: string;
    behind?: number;
    checkConclusion?: string;
    extra?: Routes;
  } = {},
): Routes {
  return {
    ...Object.fromEntries(
      COPIED.map((name) => [
        contents(name),
        { text: readFileSync(join(DIR, name), "utf8") },
      ]),
    ),
    [PULL]: {
      body: {
        state: "open",
        head: { sha: options.head ?? SHA, ref: BRANCH, repo: { full_name: R } },
        base: { ref: "main", repo: { full_name: R } },
        user: {
          login: options.author ?? "winch-author-lab[bot]",
          type: options.authorType ?? "Bot",
        },
      },
    },
    [`GET /repos/${R}`]: { body: { default_branch: "main" } },
    [`GET /repos/${R}/branches/main`]: {
      body: {
        commit: { sha: TIP },
        protected: true,
        protection: {
          enabled: true,
          required_status_checks: {
            checks: [{ context: "check", app_id: ACTIONS_APP }],
            contexts: ["check"],
            enforcement_level: "everyone",
          },
        },
      },
    },
    [`GET /repos/${R}/rules/branches/main?per_page=100`]: {
      body: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "guards" }] },
        },
      ],
    },
    [COMPARE]: {
      body: {
        merge_base_commit: { sha: MERGE_BASE },
        behind_by: options.behind ?? 0,
        files: options.files ?? [
          file("src/main.ts"),
          file(".winch/items/7-x/plan.md", "added"),
        ],
      },
    },
    [checkRunsKey("check", ACTIONS_APP)]: {
      body: {
        total_count: 1,
        check_runs: [checkRun("check", options.checkConclusion)],
      },
    },
    [checkRunsKey("guards")]: {
      body: { total_count: 1, check_runs: [checkRun("guards")] },
    },
    [DISPATCH]: {
      body: {
        workflow_run_id: 4242,
        run_url: `${API}/repos/${R}/actions/runs/4242`,
        html_url: `https://github.com/${R}/actions/runs/4242`,
      },
    },
    ...options.extra,
  };
}

const temp = mkdtempSync(join(tmpdir(), "winch-approve-"));
after(() => rmSync(temp, { recursive: true, force: true }));
let count = 0;

/** A body file in a directory of its own, and its sum. */
function bodyFile(content: string | Uint8Array = "Approve 7.\n") {
  const dir = join(temp, String(count++));
  mkdirSync(dir);
  const path = join(dir, "7-approve.md");
  writeFileSync(path, content);
  const sum = createHash("sha256").update(readFileSync(path)).digest("hex");
  return { path, sum, dir };
}

async function run(
  args: string[],
  routes: Routes = world(),
  options: { token?: string; onCall?: (key: string) => void } = {},
) {
  const github = stub(routes, options.onCall);
  const lines: string[] = [];
  let tokens = 0;
  const code = await main(
    args,
    github.fetch,
    async () => {
      tokens++;
      return options.token ?? `${TOKEN}\n`;
    },
    (line) => lines.push(line),
    DIR,
  );
  return { code, lines, log: lines.join("\n"), github, tokens };
}

function noDispatch(keys: string[]) {
  assert.ok(!keys.includes(DISPATCH), keys.join(", "));
}

describe("the approve script's arguments", () => {
  it("refuses anything but four plain arguments, before it reads anything", async () => {
    const { path, sum } = bodyFile();
    const cases: [string[], RegExp][] = [
      [[], /takes exactly 4 arguments, got 0/],
      [["7", SHA, path], /takes exactly 4 arguments, got 3/],
      [["7", SHA, path, sum, "extra"], /takes exactly 4 arguments, got 5/],
      [
        ["7", SHA, path, sum, `--${OWNER_INPUT}`],
        /takes exactly 4 arguments, got 5/,
      ],
      [["7", SHA, "--ref=x", sum], /takes no options, got "--ref=x"/],
      [["-7", SHA, path, sum], /takes no options, got "-7"/],
      [["0", SHA, path, sum], /pr must be a positive integer, got "0"/],
      [["7x", SHA, path, sum], /pr must be a positive integer/],
      [["7", SHA.slice(1), path, sum], /sha must be a full 40-character/],
      [["7", SHA.toUpperCase(), path, sum], /sha must be a full 40-character/],
      [["7", SHA, path, sum.slice(1)], /the sum must be 64 lowercase hex/],
      [["7", SHA, path, sum.toUpperCase()], /the sum must be 64 lowercase hex/],
    ];
    for (const [args, message] of cases) {
      const result = await run(args);
      assert.equal(result.code, 2, args.join(" "));
      assert.match(result.log, message);
      assert.deepEqual(result.github.keys(), []);
      assert.equal(result.tokens, 0);
    }
  });
});

describe("the body file", () => {
  it("refuses a wrong sum before it reads GitHub or asks for a token", async () => {
    const { path } = bodyFile("Approve 7.\n");
    const wrong = createHash("sha256").update("Approve 8.\n").digest("hex");
    const result = await run(["7", SHA, path, wrong]);
    assert.equal(result.code, 1);
    assert.match(
      result.log,
      /^::error::the sha256 of ".*7-approve\.md" is [0-9a-f]{64}, not [0-9a-f]{64}; nothing is read from GitHub$/m,
    );
    assert.deepEqual(result.github.keys(), []);
    assert.equal(result.tokens, 0);
  });

  it("refuses a link, a directory, an empty file, text that is not UTF-8 and a body too long for GitHub", async () => {
    const target = bodyFile();
    const link = join(target.dir, "link.md");
    symlinkSync(target.path, link);
    const empty = bodyFile("");
    const binary = bodyFile(new Uint8Array([0x41, 0xff, 0x0a]));
    const long = bodyFile("x".repeat(INPUTS_LIMIT));
    const cases: [string, string, RegExp][] = [
      [link, target.sum, /is not a link/],
      [target.dir, target.sum, /cannot read|is not a regular file/],
      [empty.path, empty.sum, /is empty$/m],
      [binary.path, binary.sum, /is not UTF-8$/m],
      [long.path, long.sum, /GitHub takes at most 65535$/m],
    ];
    for (const [path, sum, message] of cases) {
      const result = await run(["7", SHA, path, sum]);
      assert.equal(result.code, 1, path);
      assert.match(result.log, message, path);
      assert.deepEqual(result.github.keys(), []);
    }
  });

  it("sends the bytes it hashed, even when the file changes after the check", async () => {
    const { path, sum } = bodyFile("Approve 7: the bytes that were hashed.\n");
    const result = await run(["7", SHA, path, sum], world(), {
      onCall: () => writeFileSync(path, "Approve 7: something else.\n"),
    });
    assert.equal(result.code, 0, result.log);
    const sent = result.github.calls.find((call) => call.key === DISPATCH)
      ?.body as { inputs: { body: string } } | undefined;
    assert.equal(sent?.inputs.body, "Approve 7: the bytes that were hashed.\n");
  });

  it("sends a leading byte order mark with the body, as it was hashed (review 1, finding 6)", async () => {
    for (const content of [
      Buffer.from([0xef, 0xbb, 0xbf, 0x41, 0x0a]),
      Buffer.from([0xef, 0xbb, 0xbf]),
    ]) {
      const { path, sum } = bodyFile(content);
      const result = await run(["7", SHA, path, sum]);
      assert.equal(result.code, 0, result.log);
      const sent = result.github.calls.find((call) => call.key === DISPATCH)
        ?.body as { inputs: { body: string } } | undefined;
      assert.deepEqual(
        Buffer.from(sent?.inputs.body ?? "", "utf8"),
        content,
        "the body sent is every byte that was hashed",
      );
    }
  });
});

describe("the copy", () => {
  it("is compared byte for byte with both files on main before the guard runs", async () => {
    const { path, sum } = bodyFile();
    const result = await run(["7", SHA, path, sum]);
    assert.equal(result.code, 0, result.log);
    const keys = result.github.keys();
    assert.deepEqual(keys.slice(0, 2), COPIED.map(contents));
    for (const call of result.github.calls.slice(0, 2)) {
      assert.equal(call.accept, "application/vnd.github.raw+json");
    }
  });

  it("refuses when either file differs from main, names it and gives the install command", async () => {
    for (const name of COPIED) {
      const { path, sum } = bodyFile();
      const result = await run(
        ["7", SHA, path, sum],
        world({
          extra: {
            [contents(name)]: {
              text: `${readFileSync(join(DIR, name), "utf8")}// changed on main\n`,
            },
          },
        }),
      );
      assert.equal(result.code, 1, name);
      assert.match(
        result.log,
        new RegExp(
          `^::error::the copy ".*/${name.replace(".", "\\.")}" \\(sha256 [0-9a-f]{64}\\) is not \\.github/workflows/${name.replace(".", "\\.")} on main \\(sha256 [0-9a-f]{64}\\); the owner installs the copy again:$`,
          "m",
        ),
      );
      assert.ok(result.lines.includes(INSTALL_COMMAND));
      assert.ok(!result.github.keys().includes(PULL), "the guard did not run");
      noDispatch(result.github.keys());
    }
  });

  it("refuses when a file on main cannot be read", async () => {
    const { path, sum } = bodyFile();
    const result = await run(
      ["7", SHA, path, sum],
      world({ extra: { [contents("review-guard.ts")]: { status: 404 } } }),
    );
    assert.equal(result.code, 1);
    assert.match(result.log, /GitHub answered 404 to GET .*review-guard\.ts/);
    noDispatch(result.github.keys());
  });

  it("installs as root and root's own group with one command that checks the parents before it writes anything (review 1, finding 3)", () => {
    assert.equal(INSTALL_DIR, "/usr/local/libexec/winch-approve");
    assert.equal(
      INSTALL_SETTINGS,
      'u=root; g=$(id -gn "$u"); p="/ /usr /usr/local"; l=/usr/local/libexec;',
    );
    assert.equal(
      INSTALL_COMMAND,
      `git -C <clone> fetch origin && git -C <clone> archive origin/main .github/workflows/review-approve.ts .github/workflows/review-guard.ts | sudo sh -c '${INSTALL_SCRIPT}'`,
    );
    assert.ok(!INSTALL_SCRIPT.includes("'"));
    assert.ok(
      INSTALL_SCRIPT.startsWith(`set -eu; unset TMPDIR; ${INSTALL_SETTINGS} `),
    );
    const at = (text: string) => {
      const index = INSTALL_SCRIPT.indexOf(text);
      assert.ok(index >= 0, text);
      return index;
    };
    assert.ok(
      at("unset TMPDIR;") < at("mktemp"),
      "the caller's TMPDIR is dropped before mktemp (review 2, the lead's change)",
    );
    const parents = at("chk $p;");
    for (const write of ["mktemp", "tar -x", "install "]) {
      assert.ok(parents < at(write), `the parents are checked before ${write}`);
    }
    for (const text of [INSTALL_COMMAND, INSTALL_SCRIPT]) {
      const shell = spawnSync("sh", ["-n", "-c", text], { encoding: "utf8" });
      assert.equal(shell.status, 0, shell.stderr);
    }
  });

  // The check of the install script alone, run as the current user: the desk's probe on macOS was
  // `test -z "$(find /nonexistent …)"`, which passed because find's failure was lost.
  function runCheck(paths: string[], user = "$(id -un)") {
    const chk = /chk\(\) \{.*?\}; \};/.exec(INSTALL_SCRIPT)?.[0];
    assert.ok(chk !== undefined);
    return spawnSync(
      "sh",
      [
        "-c",
        `set -eu; u=${user}; ${chk} chk ${paths.map((path) => `"${path}"`).join(" ")}; echo "PROCEEDED past the check"`,
      ],
      { encoding: "utf8" },
    );
  }

  it("refuses a parent find cannot read, a link and a directory others can write, and passes only a safe one", () => {
    const tree = realpathSync(mkdtempSync(join(temp, "chk-")));
    mkdirSync(join(tree, "safe"), { mode: 0o755 });
    mkdirSync(join(tree, "open"), { mode: 0o755 });
    chmodSync(join(tree, "open"), 0o775);
    symlinkSync(join(tree, "safe"), join(tree, "link"));
    for (const path of ["missing", "open", "link"]) {
      const result = runCheck([join(tree, "safe"), join(tree, path)]);
      assert.notEqual(result.status, 0, path);
      assert.doesNotMatch(result.stdout, /PROCEEDED/, path);
    }
    const safe = runCheck([join(tree, "safe")]);
    assert.equal(safe.status, 0, safe.stderr);
    assert.match(safe.stdout, /^PROCEEDED past the check$/m);
  });

  // One clause of the check each, none of which another clause covers: on Linux a link has mode 0777, so the case of a
  // link alone does not show that `! -type d` is there; a regular file does.
  function refusedAlone(what: string, path: string, user?: string) {
    const result = runCheck([path], user);
    assert.notEqual(result.status, 0, what);
    assert.doesNotMatch(result.stdout, /PROCEEDED/, what);
    assert.match(result.stderr, /refused: not a directory only/, what);
  }

  it("refuses a parent that is a regular file (review 2, finding 3: `! -type d`)", () => {
    const tree = realpathSync(mkdtempSync(join(temp, "chk-")));
    writeFileSync(join(tree, "file"), "");
    chmodSync(join(tree, "file"), 0o755);
    refusedAlone("a regular file 0755", join(tree, "file"));
  });

  it("refuses a parent another user owns (review 2, finding 3: `! -user`)", () => {
    const tree = realpathSync(mkdtempSync(join(temp, "chk-")));
    mkdirSync(join(tree, "mine"), { mode: 0o755 });
    const other = userInfo().username === "root" ? "nobody" : "root";
    refusedAlone(
      `the runner's own 0755 directory, u=${other}`,
      join(tree, "mine"),
      other,
    );
  });

  it("refuses a parent others can write and its group cannot (review 2, finding 3: `-perm -o+w`)", () => {
    const tree = realpathSync(mkdtempSync(join(temp, "chk-")));
    mkdirSync(join(tree, "others"), { mode: 0o755 });
    chmodSync(join(tree, "others"), 0o757);
    refusedAlone("a 0757 directory", join(tree, "others"));
  });

  it("installs into a tree it checked and refuses every unsafe tree without writing there (review 1, finding 3)", () => {
    const user = userInfo().username;
    const group = spawnSync("id", ["-gn"], { encoding: "utf8" }).stdout.trim();
    const source = mkdtempSync(join(temp, "archive-"));
    mkdirSync(join(source, ".github/workflows"), { recursive: true });
    for (const name of COPIED) {
      copyFileSync(join(DIR, name), join(source, ".github/workflows", name));
    }
    const realMktemp = spawnSync("sh", ["-c", "command -v mktemp"], {
      encoding: "utf8",
    }).stdout.trim();
    assert.ok(realMktemp.startsWith("/"), realMktemp);
    const archive = spawnSync(
      "tar",
      [
        "-c",
        "-C",
        source,
        ...COPIED.map((name) => `.github/workflows/${name}`),
      ],
      { encoding: "buffer" },
    ).stdout;
    assert.ok(archive.length > 0);

    function install(prepare: (root: string) => void, input: Buffer = archive) {
      const root = realpathSync(mkdtempSync(join(temp, "root-")));
      mkdirSync(join(root, "usr/local"), { recursive: true, mode: 0o755 });
      const scratch = realpathSync(mkdtempSync(join(temp, "tmp-")));
      // A mktemp ahead on PATH that notes each directory the real one makes, to see where it lands and that it goes.
      const stub = mkdtempSync(join(temp, "stub-"));
      const made = join(stub, "made");
      writeFileSync(made, "");
      writeFileSync(
        join(stub, "mktemp"),
        `#!/bin/sh\nd=$(${realMktemp} "$@") || exit 1\nprintf '%s\\n' "$d" >> "${made}"\nprintf '%s\\n' "$d"\n`,
        { mode: 0o755 },
      );
      prepare(root);
      const settings = `u=${user}; g=${group}; p="${root} ${root}/usr ${root}/usr/local"; l=${root}/usr/local/libexec;`;
      const script = INSTALL_SCRIPT.replace(INSTALL_SETTINGS, settings);
      assert.notEqual(script, INSTALL_SCRIPT);
      const result = spawnSync("sh", ["-c", script], {
        input,
        env: {
          PATH: `${stub}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          TMPDIR: scratch,
        },
        encoding: "utf8",
      });
      return {
        result,
        root,
        libexec: join(root, "usr/local/libexec"),
        copy: join(root, "usr/local/libexec/winch-approve"),
        scratch,
        temporaries: readFileSync(made, "utf8").split("\n").filter(Boolean),
        temporaryLeft: [
          ...readdirSync(scratch),
          ...readFileSync(made, "utf8")
            .split("\n")
            .filter((path) => path !== "" && existsSync(path)),
        ],
      };
    }
    const mode = (path: string) => statSync(path).mode & 0o777;

    const fresh = install(() => undefined);
    assert.equal(fresh.result.status, 0, fresh.result.stderr);
    const [temporary, ...more] = fresh.temporaries;
    assert.ok(
      temporary !== undefined && more.length === 0,
      fresh.temporaries.join(", "),
    );
    assert.ok(
      !temporary.startsWith(fresh.scratch),
      `the temporary directory is not in the caller's TMPDIR: ${temporary}`,
    );
    assert.equal(mode(fresh.libexec), 0o755);
    assert.equal(mode(fresh.copy), 0o755);
    assert.deepEqual(readdirSync(fresh.copy).sort(), [...COPIED].sort());
    for (const name of COPIED) {
      assert.equal(mode(join(fresh.copy, name)), 0o555, name);
      assert.ok(
        readFileSync(join(fresh.copy, name)).equals(
          readFileSync(join(DIR, name)),
        ),
        name,
      );
      assert.match(
        fresh.result.stdout,
        new RegExp(`^[0-9a-f]{64}  ${join(fresh.copy, name)}$`, "m"),
      );
    }
    assert.deepEqual(fresh.temporaryLeft, []);

    const again = install((root) => {
      const copy = join(root, "usr/local/libexec/winch-approve");
      mkdirSync(copy, { recursive: true, mode: 0o755 });
      for (const name of COPIED) writeFileSync(join(copy, name), "old\n");
    });
    assert.equal(again.result.status, 0, again.result.stderr);
    for (const name of COPIED) {
      assert.ok(
        readFileSync(join(again.copy, name)).equals(
          readFileSync(join(DIR, name)),
        ),
        name,
      );
    }

    const unsafe: [string, (root: string) => void, RegExp][] = [
      [
        "a parent others can write",
        (root) => chmodSync(join(root, "usr/local"), 0o775),
        /refused: not a directory only/,
      ],
      [
        "a parent that is a link",
        (root) => {
          rmSync(join(root, "usr/local"), { recursive: true });
          mkdirSync(join(root, "real"), { mode: 0o755 });
          symlinkSync(join(root, "real"), join(root, "usr/local"));
        },
        /refused: not a directory only/,
      ],
      [
        "a parent that is missing",
        (root) => rmSync(join(root, "usr/local"), { recursive: true }),
        /./,
      ],
    ];
    for (const [what, prepare, message] of unsafe) {
      const run = install(prepare);
      assert.notEqual(run.result.status, 0, what);
      assert.match(run.result.stderr, message, what);
      assert.ok(!existsSync(join(run.root, "real/libexec")), what);
      assert.ok(!existsSync(run.libexec), what);
      assert.deepEqual(
        run.temporaryLeft,
        [],
        `${what}: nothing written, not even a temporary directory`,
      );
    }

    const linked: [string, (root: string) => void][] = [
      [
        "the directory for the copy is a link",
        (root) => {
          mkdirSync(join(root, "elsewhere"), { mode: 0o755 });
          symlinkSync(join(root, "elsewhere"), join(root, "usr/local/libexec"));
        },
      ],
      [
        "the copy's directory is a link",
        (root) => {
          mkdirSync(join(root, "usr/local/libexec"), { mode: 0o755 });
          mkdirSync(join(root, "elsewhere"), { mode: 0o755 });
          symlinkSync(
            join(root, "elsewhere"),
            join(root, "usr/local/libexec/winch-approve"),
          );
        },
      ],
    ];
    for (const [what, prepare] of linked) {
      const run = install(prepare);
      assert.notEqual(run.result.status, 0, what);
      assert.match(run.result.stderr, /refused: not a directory only/, what);
      assert.deepEqual(readdirSync(join(run.root, "elsewhere")), [], what);
      assert.deepEqual(run.temporaryLeft, [], what);
    }

    const crowded = install((root) => {
      const copy = join(root, "usr/local/libexec/winch-approve");
      mkdirSync(copy, { recursive: true, mode: 0o755 });
      writeFileSync(join(copy, "other.ts"), "x\n");
    });
    assert.notEqual(crowded.result.status, 0);
    assert.match(crowded.result.stderr, /holds more than the two files/);
    assert.deepEqual(readdirSync(crowded.copy), ["other.ts"]);

    // An archive git could not fill: one file only, and nothing at all (which GNU tar refuses by itself and BSD tar
    // may not); either way nothing is written and the temporary directory is gone.
    const half = spawnSync(
      "tar",
      ["-c", "-C", source, ".github/workflows/review-approve.ts"],
      { encoding: "buffer" },
    ).stdout;
    for (const [what, input, message] of [
      [
        "one file",
        half,
        /refused: the archive holds no \.github\/workflows\/review-guard\.ts/,
      ],
      ["no archive", Buffer.alloc(0), /./],
    ] as const) {
      const run = install(() => undefined, input);
      assert.notEqual(run.result.status, 0, what);
      assert.match(run.result.stderr, message, what);
      assert.ok(!existsSync(run.libexec), what);
      assert.deepEqual(run.temporaryLeft, [], what);
    }
  });

  it("is installed by the command docs/setup.md gives, word for word", () => {
    const setup = readFileSync(
      new URL("../docs/setup.md", import.meta.url),
      "utf8",
    );
    assert.ok(setup.includes(`\n${INSTALL_COMMAND}\n`));
    assert.ok(
      setup.includes(
        '"Bash(/usr/local/libexec/winch-approve/review-approve.ts *)"',
      ),
    );
  });
});

describe("the guard before the start", () => {
  async function refused(routes: Routes, message: RegExp) {
    const { path, sum } = bodyFile();
    const result = await run(["7", SHA, path, sum], routes);
    assert.equal(result.code, 1, result.log);
    assert.match(result.log, message);
    assert.match(
      result.log,
      /^nothing started: review\.yml would refuse this approve$/m,
    );
    noDispatch(result.github.keys());
    return result;
  }

  it("refuses a pull request that changes a reserved path, names it and leaves it with the owner", async () => {
    const result = await refused(
      world({
        files: [file("src/main.ts"), file(".github/workflows/check.yml")],
      }),
      /^ {2}"\.github\/workflows\/check\.yml" \(modified\)$/m,
    );
    assert.match(
      result.log,
      /^pull request #7 stays with the owner: the owner approves it with the command file and merges it; this script never approves it$/m,
    );
  });

  it("refuses the setup beside an item folder", async () => {
    await refused(
      world({
        files: [
          file(".winch/items/7-x/plan.md", "added"),
          file(".winch/setup.yaml"),
        ],
      }),
      /^ {2}"\.winch\/setup\.yaml" \(modified\)$/m,
    );
  });

  it("refuses a change of the package version", async () => {
    const raw = (ref: string) =>
      `GET /repos/${R}/contents/package.json?ref=${ref}`;
    await refused(
      world({
        files: [file("package.json")],
        extra: {
          [`GET /repos/${R}/git/trees/${SHA}`]: {
            body: {
              truncated: false,
              tree: [{ path: "package.json", mode: "100644", type: "blob" }],
            },
          },
          [raw(MERGE_BASE)]: { text: '{"version":"0.1.0"}' },
          [raw(SHA)]: { text: '{"version":"0.1.1"}' },
        },
      }),
      /^ {2}"package\.json" \(version "0\.1\.0" -> "0\.1\.1"\)$/m,
    );
  });

  it("never tells its caller to set the owner input, also for the owner's own pull request", async () => {
    const result = await refused(
      world({
        files: [file(".github/workflows/review.yml")],
        author: OWNER,
        authorType: "User",
        extra: {
          [`GET /repos/${R}/activity?${new URLSearchParams({ ref: `refs/heads/${BRANCH}`, per_page: "100" })}`]:
            {
              body: [
                {
                  ref: `refs/heads/${BRANCH}`,
                  after: SHA,
                  activity_type: "push",
                  actor: { login: OWNER, type: "User" },
                },
              ],
            },
        },
      }),
      /stays with the owner/,
    );
    assert.ok(!result.log.includes(OWNER_INPUT), result.log);
  });

  it("refuses an old sha, a red required check and a head behind main", async () => {
    await refused(
      world({ head: MOVED }),
      new RegExp(`sha ${SHA} is not the head of pull request #7`),
    );
    await refused(
      world({ checkConclusion: "failure" }),
      /"check" of app 15368: check run concluded "failure"/,
    );
    await refused(world({ behind: 2 }), /is 2 commits behind "main"/);
  });
});

describe("the start of review.yml", () => {
  it("starts review.yml on main once, with the approve, the body and the owner input off", async () => {
    const { path, sum } = bodyFile("Approve 7.\n\nAll green.\n");
    const result = await run(["7", SHA, path, sum]);
    assert.equal(result.code, 0, result.log);
    const dispatches = result.github.calls.filter(
      (call) => call.key === DISPATCH,
    );
    assert.equal(dispatches.length, 1);
    assert.deepEqual(dispatches[0]?.body, {
      ref: "main",
      inputs: {
        pr: "7",
        sha: SHA,
        verdict: "approve",
        body: "Approve 7.\n\nAll green.\n",
        [OWNER_INPUT]: "false",
      },
    });
    assert.equal(result.github.keys().at(-1), DISPATCH);
    assert.match(
      result.log,
      new RegExp(
        `^started review\\.yml on main: approve ${SHA} of pull request #7, body sha256 ${sum}; https://github\\.com/${R}/actions/runs/4242$`,
        "m",
      ),
    );
  });

  it("fails when GitHub does not take the start", async () => {
    const { path, sum } = bodyFile();
    const result = await run(
      ["7", SHA, path, sum],
      world({
        extra: { [DISPATCH]: { status: 422, body: { message: "no" } } },
      }),
    );
    assert.equal(result.code, 1);
    assert.match(result.log, /GitHub answered 422 to POST .*dispatches/);
  });

  it("sends the token from gh only to GitHub's API and never writes it", async () => {
    const { path, sum } = bodyFile();
    const result = await run(["7", SHA, path, sum]);
    assert.equal(result.code, 0, result.log);
    for (const call of result.github.calls) {
      assert.equal(call.authorization, `Bearer ${TOKEN}`);
      assert.ok(!call.key.includes(TOKEN));
    }
    assert.ok(!result.log.includes(TOKEN));
  });

  it("refuses an empty token before any read", async () => {
    const { path, sum } = bodyFile();
    const result = await run(["7", SHA, path, sum], world(), { token: " \n" });
    assert.equal(result.code, 1);
    assert.match(result.log, /^::error::gh auth token gave an empty token$/m);
    assert.deepEqual(result.github.keys(), []);
  });
});

describe("the file the host rule names", () => {
  it("is owner-reserved, executable, and imports only node: modules and the guard", () => {
    assert.ok(isOwnerReserved(".github/workflows/review-approve.ts"));
    assert.ok((statSync(SCRIPT).mode & 0o111) === 0o111);
    const source = readFileSync(SCRIPT, "utf8");
    assert.ok(source.startsWith("#!/usr/bin/env node\n"));
    const imports = [
      ...source.matchAll(
        /^\s*} from "([^"]+)";$|^import .* from "([^"]+)";$/gm,
      ),
    ].map((match) => match[1] ?? match[2]);
    assert.ok(imports.length > 0);
    for (const name of imports) {
      assert.ok(
        name?.startsWith("node:") || name === "./review-guard.ts",
        String(name),
      );
    }
  });

  function copy(): string {
    const dir = mkdtempSync(join(temp, "copy-"));
    for (const name of COPIED) {
      copyFileSync(join(DIR, name), join(dir, name));
      chmodSync(join(dir, name), 0o555);
    }
    return dir;
  }

  // A stand-in gh that leaves a mark when anything calls it; the sum refusal comes before any token.
  function standinGh(): { bin: string; mark: string } {
    const bin = mkdtempSync(join(temp, "bin-"));
    const mark = join(bin, "called");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch '${mark}'\nexit 1\n`);
    chmodSync(join(bin, "gh"), 0o755);
    return { bin, mark };
  }

  it("runs from a copy outside the repository, started by its own path as the host rule starts it", () => {
    const dir = copy();
    assert.ok(!existsSync(join(dir, "package.json")));
    const { bin, mark } = standinGh();
    const { path } = bodyFile();
    for (const script of [
      join(dir, "review-approve.ts"),
      (() => {
        const link = join(temp, `link-${count++}`);
        symlinkSync(dir, link, "dir");
        return join(link, "review-approve.ts");
      })(),
    ]) {
      const result = spawnSync(script, ["7", SHA, path, "0".repeat(64)], {
        cwd: temp,
        env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` },
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.equal(
        result.status,
        1,
        `${script}\n${result.stdout}${result.stderr}`,
      );
      assert.match(
        result.stdout,
        /^::error::the sha256 of ".*" is [0-9a-f]{64}, not 0{64}; nothing is read from GitHub$/m,
      );
      assert.ok(!existsSync(mark), "gh was not called");
    }
  });

  it("answers wrong arguments with exit 2 and the usage", () => {
    const dir = copy();
    const result = spawnSync(join(dir, "review-approve.ts"), ["7"], {
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(
      result.stdout,
      /^usage: review-approve\.ts <pr> <sha> <body-file> <sha256 of the body file>$/m,
    );
  });
});
