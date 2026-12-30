import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { type CheckRun, checksText } from "../src/checks.ts";
import type {
  CommentContent,
  Field,
  Section,
  Table,
} from "../src/content/model.ts";
import { GitHubHost, pullRequestMarkdown } from "../src/host/github.ts";
import {
  findMachinePaths,
  type MachinePaths,
  machinePaths,
  relativeContent,
  replaceMachinePaths,
} from "../src/machine-paths.ts";
import { type Context, run } from "../src/main.ts";
import { checksReport } from "../src/phase.ts";
import { pushBranch } from "../src/publish.ts";
import { machinePathsInBody } from "../src/pull-request.ts";
import type { ExecutionRecord } from "../src/record.ts";
import { ACTIONS } from "../src/run.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { GitHubTracker } from "../src/tracker/github.ts";
import {
  git,
  gitEnv,
  makeRepos,
  type Repos,
  writeFile,
} from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import { runAgent, type Turn } from "./helpers/run-agent.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import { standInAgent } from "./helpers/standin-agent.ts";
import {
  BRANCH,
  cloneBranch,
  envWith,
  FaultyTracker,
  ITEM_DIR,
  onOrigin,
  trackerWith,
} from "./helpers/step-run.ts";

// No artifact of a run names a path of the machine it ran on (#95). The directories are made up
// or temporary; the runs take the temporary repository's parent as the home directory, so the
// clone lies under it as on a developer's machine.

const scratch = mkdtempSync(join(tmpdir(), "winch-machine-paths-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const AL: MachinePaths = {
  clone: ["/Users/al/dev/app"],
  home: ["/Users/al"],
};

const GITHUB = new GitHubHost({
  owner: "acme",
  repo: "widgets",
  env: { GITHUB_TOKEN: "test-token" },
  fetch: () => Promise.reject(new Error("no network")),
});

/** A text in every place of a pull request's body, as the GitHub adapter reads it back. */
function inBody(text: string): string {
  const section = {
    heading: text,
    lines: [text],
    table: { columns: [text], rows: [[text]] },
  };
  return GITHUB.shownBody(
    pullRequestMarkdown({
      title: text,
      fields: [{ name: text, value: text }],
      sections: [section, { ...section, collapsed: true }],
    }),
  );
}

/**
 * The check finds nothing in a body winch wrote from a text the replacement leaves as it is, nor
 * with what the renderer writes in another way put anywhere into that text.
 */
function assertBodyClean(text: string, paths: MachinePaths): void {
  for (let at = 0; at <= text.length; at += 1) {
    for (const put of ["@", "$", "fix #3 ", "www."]) {
      const changed = text.slice(0, at) + put + text.slice(at);
      if (replaceMachinePaths(changed, paths) !== changed) continue;
      assert.deepEqual(findMachinePaths(inBody(changed), paths), [], changed);
    }
  }
}

describe("the replacement and the check, on one line of text (#95)", () => {
  const replaced: Array<[string, string, string]> = [
    [
      "a path inside the clone",
      "  /Users/al/dev/app/.venv/lib/job.py:888: Warning",
      "  .venv/lib/job.py:888: Warning",
    ],
    [
      "a quoted location",
      "location: '/Users/al/dev/app/test/cli.test.ts:57:3'",
      "location: 'test/cli.test.ts:57:3'",
    ],
    [
      "a path under the home directory outside the clone",
      "/Users/al/.cache/x.log",
      "~/.cache/x.log",
    ],
    [
      "a file:// path inside the clone",
      "at test (file:///Users/al/dev/app/test/x.test.ts:57:3)",
      "at test (test/x.test.ts:57:3)",
    ],
    [
      "a file:// path under the home directory",
      "at file:///Users/al/lib/y.mjs:1:2",
      "at ~/lib/y.mjs:1:2",
    ],
    ["the clone itself", "cd /Users/al/dev/app && make", "cd . && make"],
    ["the clone with a slash", "in `/Users/al/dev/app/`.", "in `./`."],
    ["the home directory itself", "HOME=/Users/al.", "HOME=~."],
    [
      "each path of a list",
      "/usr/bin:/Users/al/bin:/Users/al/dev/app/bin",
      "/usr/bin:~/bin:bin",
    ],
    ["an option's path", "-I/Users/al/dev/app/include", "-Iinclude"],
    [
      "a path after an escaped line break",
      '"ok\\n/Users/al/dev/app/a.ts"',
      '"ok\\na.ts"',
    ],
    ["a removed line of a diff", "-/Users/al/x", "-~/x"],
    ["emphasis around a path", "_/Users/al/dev/app_", "_._"],
    [
      "a sibling of the clone whose name only starts like it",
      "/Users/al/dev/app-old/x and /Users/al/dev/apps",
      "~/dev/app-old/x and ~/dev/apps",
    ],
    ["two slashes", "/Users/al/dev/app//src/a.ts", "src/a.ts"],
    [
      "a path after one progress dot, as python -m unittest prints it",
      "./Users/al/dev/app/test_x.py:5: DeprecationWarning: old",
      ". test_x.py:5: DeprecationWarning: old",
    ],
    [
      "a path after progress dots",
      "..../Users/al/dev/app/x.py:3:",
      ".... x.py:3:",
    ],
    ["a path after a result letter", ".F/Users/al/x.py:3:", ".F~/x.py:3:"],
    [
      "a path after unix://",
      "at unix:///Users/al/.docker/run/docker.sock",
      "at unix://~/.docker/run/docker.sock",
    ],
    [
      "a path after sqlite:///",
      "sqlite:////Users/al/dev/app/test.db",
      "sqlite:///./test.db",
    ],
    [
      "a path after webpack://",
      "webpack:///Users/al/dev/app/src/a.ts:1:2",
      "webpack://./src/a.ts:1:2",
    ],
    [
      "a path after /@fs",
      "/@fs/Users/al/dev/app/src/a.ts, /@fs/Users/al/x",
      "/@fs/./src/a.ts, /@fs/~/x",
    ],
    [
      "a path after /@fs in a web address",
      "http://localhost:5173/@fs/Users/al/dev/app/src/a.ts?t=1",
      "http://localhost:5173/@fs/./src/a.ts?t=1",
    ],
    [
      "a path in the query of a web address",
      "http://localhost:5173/__open?file=/Users/al/dev/app/src/a.ts:1",
      "http://localhost:5173/__open?file=src/a.ts:1",
    ],
    [
      "a file:// path with a host",
      "file://localhost/Users/al/x, file://mac.local/Users/al/dev/app/a.c",
      "~/x, a.c",
    ],
    [
      "a path after vscode://file",
      "vscode://file/Users/al/dev/app/a.ts:1 vscode://file/Users/al/x",
      "vscode://file/./a.ts:1 vscode://file/~/x",
    ],
    [
      "a path after /@fs below another path",
      "/_nuxt/@fs/Users/al/dev/app/src/a.ts",
      "/_nuxt/@fs/./src/a.ts",
    ],
    [
      "a path with one / too many after /@fs and the data volume",
      "/@fs//Users/al/x http://localhost:5173/@fs//Users/al/x /System/Volumes/Data//Users/al/x",
      "/@fs/~/x http://localhost:5173/@fs/~/x ~/x",
    ],
    [
      "a path after a remote host of an editor",
      "vscode-remote://ssh-remote+box/Users/al/x vscode-remote://wsl%2BUbuntu/Users/al/x",
      "vscode-remote://ssh-remote+box/~/x vscode-remote://wsl%2BUbuntu/~/x",
    ],
    [
      "a path after a name behind a scheme's host",
      "webpack://@scope/pkg/Users/al/dev/app/a.ts vscode://vscode-remote/ssh-remote+box/Users/al/x",
      "webpack://@scope/pkg a.ts vscode://vscode-remote/ssh-remote+box~/x",
    ],
    [
      "a path after /..",
      "/tmp/b/../../Users/al/dev/app/a.ts ~/../../Users/al/x",
      "/tmp/b/../.. a.ts ~/../..~/x",
    ],
    [
      "a path another one leaves behind",
      "./file:///Users/al/dev/app/Users/al/x ../Users/al+/Users/al",
      "./.~/x ..~+~",
    ],
    [
      "a path after a long option",
      "-isystem/Users/al/dev/app/include",
      "-isystem include",
    ],
    [
      "a path after a quoted colour code",
      "\\u001b[31m/Users/al/dev/app/x",
      "\\u001b[31m x",
    ],
    [
      "a struck out path",
      "~~/Users/al/dev/app/src/a.ts~~ ~~/Users/al/x~~",
      "~~src/a.ts~~ ~~ ~/x~~",
    ],
    [
      "a path with one / too many",
      "//Users/al/dev/app/x /Users//al/x",
      "x ~/x",
    ],
    [
      "a path by the macOS data volume",
      "/System/Volumes/Data/Users/al/dev/app/x",
      "x",
    ],
    [
      "a relative path that names the directory by chance",
      "./Users/al/x backup/Users/al/x",
      ".~/x backup~/x",
    ],
    [
      "a directory joined to an absolute path, as Node prints it",
      "open '/Users/al/dev/app/Users/al/dev/app/config.json'",
      "open '. config.json'",
    ],
    [
      "a directory joined to an absolute path after sqlite:///",
      "sqlite:////Users/al/dev/app/Users/al/dev/app/t.db",
      "sqlite:///. t.db",
    ],
    [
      "a directory joined to an absolute path after /@fs",
      "http://localhost:5173/@fs/Users/al/dev/app/Users/al/dev/app/main.py",
      "http://localhost:5173/@fs/. main.py",
    ],
    ["the clone in bold", "in **/Users/al/dev/app/**", "in **./**"],
    ["the clone in emphasis", "_/Users/al/dev/app/_", "_./_"],
    ["the clone in a question", "Is it /Users/al/dev/app/?", "Is it ./?"],
    ["a glob", "/Users/al/dev/app/**/*.ts", "**/*.ts"],
    ["a file named with _", "/Users/al/dev/app/__init__.py", "__init__.py"],
    [
      "a sibling of the clone whose name goes on with punctuation",
      "/Users/al/dev/app-/x and /Users/al/dev/app+/x",
      "~/dev/app-/x and ~/dev/app+/x",
    ],
  ];
  for (const [what, before, expected] of replaced) {
    it(`replaces ${what}, and the check finds it before and not after`, () => {
      assert.equal(replaceMachinePaths(before, AL), expected);
      assert.equal(replaceMachinePaths(expected, AL), expected);
      assert.deepEqual(
        findMachinePaths(`first\n${before}`, AL).map(({ line }) => line),
        [2],
      );
      assert.deepEqual(findMachinePaths(expected, AL), []);
    });
  }

  for (const [what, text] of [
    ["another absolute path", "/usr/lib/python3/job.py:1 and /tmp/x"],
    ["another user's home directory", "/Users/alice/x and /Users/alice"],
    ["a longer name", "/Users/al.old/x, /Users/al-2, /Users/al_b, /Users/alé"],
    ["a name that goes on with punctuation", "/Users/al-/x and /Users/al./x"],
    ["the same names deeper in another path", "/mnt/Users/al/dev/app/x"],
    ["the same names in another path of a scheme", "file:///mnt/Users/al/x"],
    ["the same names in a path under ~", "~/Users/al/x"],
    ["the same names in a web address", "https://example.com/Users/al/x"],
    ["the same names in an http address", "http://example.com/Users/al/x"],
    ["the same names after an @ in an address", "https://x.test/@s/Users/al/x"],
    ["the same names after an @ in a path", "/mnt/node@22/Users/al/x"],
    ["a file:// path elsewhere", "file:///usr/lib/x and file:///Users/alice/x"],
    ["a percent-encoded address", "file:///Users%2Fal/x"],
    ["a directory name made from a path", "-Users-al-dev-app"],
  ] as const) {
    it(`leaves ${what} as it is, and the check does not find it`, () => {
      assert.equal(replaceMachinePaths(text, AL), text);
      assert.deepEqual(findMachinePaths(text, AL), []);
      assertBodyClean(text, AL);
    });
  }

  // A directory that does not carry the user's name: the strict rule.
  const app: MachinePaths = { clone: ["/app"], home: ["/root"] };
  const srcApp: MachinePaths = { clone: ["/src/app"], home: ["/root"] };
  const inRoot: MachinePaths = { clone: ["/root/app"], home: ["/root"] };
  const srvApp: MachinePaths = { clone: ["/srv/app"], home: ["/Users/al"] };
  for (const [what, paths, before, expected] of [
    [
      "/srv/app and a path with one",
      srvApp,
      "/srv/app/Users/al/t.db",
      ".~/t.db",
    ],
    ["/src/app", srcApp, "/src/app/page.tsx:3", "page.tsx:3"],
    [
      "/src/app after three dots",
      srcApp,
      ".../src/app/page.tsx",
      "... page.tsx",
    ],
    ["/app after four dots", app, "..../app/x.py:3:", ".... x.py:3:"],
    ["/src/app after -I", srcApp, "-I/src/app/include", "-Iinclude"],
    ["/app", app, "/app/main.py and /root/x", "main.py and ~/x"],
    ["/app after sqlite:///", app, "sqlite:////app/t.db", "sqlite:///./t.db"],
    [
      "/app and app in it after sqlite:///",
      app,
      "sqlite:////app/app/test.db",
      "sqlite:///./app/test.db",
    ],
    [
      "/app and app in it after /@fs",
      app,
      "http://localhost:5173/@fs/app/app/main.py",
      "http://localhost:5173/@fs/./app/main.py",
    ],
    [
      "/app and app in it after vscode://file",
      app,
      "vscode://file/app/app/main.py",
      "vscode://file/./app/main.py",
    ],
    [
      "/app after vscode://file",
      app,
      "vscode://file/app/x",
      "vscode://file/./x",
    ],
    ["/app after file:// with a host", app, "file://h/app/x", "x"],
    ["/app after /@fs", app, "/@fs/app/x", "/@fs/./x"],
    ["/root/app", inRoot, "/root/app/x and /root/y", "x and ~/y"],
  ] as const) {
    it(`replaces a path in a directory without a user's name: ${what}`, () => {
      assert.equal(replaceMachinePaths(before, paths), expected);
      assert.equal(replaceMachinePaths(expected, paths), expected);
      assert.equal(findMachinePaths(before, paths).length, 1);
      assert.deepEqual(findMachinePaths(expected, paths), []);
    });
  }
  for (const [what, paths, text] of [
    ["/src/app", srcApp, "packages/web/src/app/page.tsx"],
    ["/src/app after one dot", srcApp, "./src/app/page.tsx"],
    ["/src/app after two dots", srcApp, "../src/app/page.tsx"],
    ["/src/app after a result letter", srcApp, ".F/src/app/x.py:3:"],
    ["/src/app in another path", srcApp, "/mnt/src/app/page.tsx"],
    ["/app", app, "./app/main.py and ../app/main.py"],
    ["/app on a server", app, "postgres://db/app and https://x.test/app/y"],
    ["/app after an @", app, "/mnt/@/app/x"],
    ["/app and /root after two slashes", app, "//app/main.py and //root/x"],
    ["/root", app, "./root/x and chroot/root/x"],
    ["/root/app", inRoot, "chroot/root/app/x and ./root/app/x"],
  ] as const) {
    it(`leaves a path that only holds the same names: ${what}`, () => {
      assert.equal(replaceMachinePaths(text, paths), text);
      assert.deepEqual(findMachinePaths(text, paths), []);
      assertBodyClean(text, paths);
    });
  }

  it("finds nothing in what the replacement returns, whatever stands around the paths", () => {
    const parts = [
      ...["/Users/al", "/Users/al/dev/app", "/src/app", "/app", "/root", "/"],
      ...["//", "~", "~~", ".", "..", "F", "a", "x.ts", "-", "_", "-I", "\\n"],
      ...[":", "://", "file://", "http://", "https://h", "unix://", "/@fs"],
      ...["/System/Volumes/Data", " ", "\n", "*", "?", "=", "`", "é", "/mnt"],
      ...["://file", "+", "%", "@", "$", "/..", "&", "<", "fix", " #3", ":80"],
      ...["/Users/al/Users/al", "/Users/al/dev/app/Users/al/dev/app"],
      ...["/srv/app", "/srv/app/Users/al"],
      ...["/app/app", "/src/app/src/app", "/root/app/root/app"],
    ];
    let seed = 7;
    const next = (below: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % below;
    };
    const machines = [AL, app, srcApp, inRoot, srvApp];
    for (let turn = 0; turn < 40_000; turn += 1) {
      let text = "";
      for (let left = 1 + next(8); left > 0; left -= 1) {
        text += parts[next(parts.length)];
      }
      const paths = machines[turn % machines.length] as MachinePaths;
      const result = replaceMachinePaths(text, paths);
      assert.deepEqual(findMachinePaths(result, paths), [], text);
      assert.equal(replaceMachinePaths(result, paths), result, text);
      assert.equal(
        result !== text,
        findMachinePaths(text, paths).length > 0,
        text,
      );
      assert.deepEqual(findMachinePaths(inBody(result), paths), [], text);
    }
  });

  it("goes over its result until nothing is left, and leaves a text made to need more passes to the check", () => {
    const paths = { clone: ["/Users/a-b/app"], home: ["/Users/a-b"] };
    // Each pass takes out the innermost clone, which brings the next one together.
    const nested = (depth: number) => {
      let inner = "";
      for (let left = depth; left > 0; left -= 1) {
        inner = `/Users/a-${inner}b/app/`;
      }
      return `x/Users/a-${inner}b/y`;
    };
    assert.equal(replaceMachinePaths(nested(5), paths), "x~/y");
    for (const part of ["/@fs/Users/a-b/x", "/../../Users/a-b/x"]) {
      const result = replaceMachinePaths(part.repeat(50), paths);
      assert.deepEqual(findMachinePaths(result, paths), []);
    }
    const left = replaceMachinePaths(nested(50), paths);
    assert.equal(findMachinePaths(left, paths).length, 1);
  });

  it("says which directory a line holds and never the path", () => {
    assert.deepEqual(
      findMachinePaths("/Users/al/x\nok\n/Users/al/dev/app/y /Users/al", AL),
      [
        { line: 1, what: "the home directory" },
        { line: 3, what: "the path of this clone and the home directory" },
      ],
    );
  });

  it("reaches every string of comment content", () => {
    const content = {
      title: "/Users/al/t",
      fields: [{ name: "/Users/al/n", value: "/Users/al/v" }],
      sections: [
        {
          heading: "/Users/al/h",
          lines: ["/Users/al/dev/app/l"],
          table: { columns: ["/Users/al/c"], rows: [["/Users/al/r"]] },
        },
      ],
    };
    const result = relativeContent(content, (text) =>
      replaceMachinePaths(text, AL),
    );
    assert.doesNotMatch(JSON.stringify(result), /Users/);
    assert.deepEqual(result.sections[0]?.lines, ["l"]);
    assert.deepEqual(result.sections[0]?.table?.rows, [["~/r"]]);
  });
});

describe("the output of a check whose start was not kept (#95)", () => {
  const result = (output: Buffer, dropped: number) => {
    const lint: CheckRun = {
      command: "lint",
      exitCode: 0,
      signal: null,
      timedOut: false,
      startError: null,
      ms: 1,
      output,
      dropped,
    };
    return { green: true, interrupted: false, notRun: [], runs: [lint] };
  };
  const report = (output: Buffer, dropped: number) =>
    checksReport(["lint"], result(output, dropped), "here", 600);
  const line = 'Users/al/dev/app/src/a.ts","messages":[] ok';

  for (const [what, output, shown] of [
    ["up to a quote", line, '","messages":[] ok'],
    ["up to white space", "al/dev/app/src/a.ts:1 bad", " 1 problem"],
    ["up to the line's end", "al/dev/app/src/a.ts\nnext", "next"],
  ] as const) {
    it(`loses the first word, ${what}`, () => {
      const text = report(
        Buffer.from(
          what === "up to white space" ? `${output}\n 1 problem` : output,
        ),
        100,
      );
      assert.doesNotMatch(text, /\bal\/dev/);
      assert.ok(text.includes(`\n${shown}\n`), text);
    });
  }

  it("is nothing when it is one word, also when the cut stands inside a character", () => {
    const cut = Buffer.from("\u00e9/Users/al/dev/app/x").subarray(1);
    const text = report(cut, 100);
    assert.match(text, /^The output of `lint` was not kept: /m);
    assert.doesNotMatch(text, /printed nothing/);
    assert.match(report(Buffer.from(""), 0), /^`lint` printed nothing\.$/m);
  });

  it("loses the first word in checks.txt, which the next attempt reads, too", () => {
    const text = checksText(result(Buffer.from(line), 100), "here", 600);
    assert.doesNotMatch(text, /al\/dev/);
    assert.ok(text.includes('","messages":[] ok'), text);
  });

  it("stays whole when all of it was kept", () => {
    assert.ok(report(Buffer.from(line), 0).includes(`\n${line}\n`));
  });
});

describe("where the machine keeps the clone and the home directory (#95)", () => {
  const root = realpathSync(mkdtempSync(join(scratch, "places-")));
  const home = join(root, "home");
  const clone = join(home, "dev", "app");
  mkdirSync(join(clone, "src"), { recursive: true });
  const homeLink = join(root, "home-link");
  symlinkSync(home, homeLink);
  const cloneLink = join(root, "app-link");
  symlinkSync(clone, cloneLink);

  for (const [what, value] of [
    ["unset", undefined],
    ["empty", ""],
    ["/", "/"],
    ["//", "//"],
    ["not absolute", "home"],
  ] as const) {
    it(`takes no home directory from a HOME that is ${what}`, () => {
      const paths = machinePaths(clone, clone, { HOME: value });
      assert.deepEqual(paths, { clone: [clone], home: [] });
      const text = `/usr/x ${home}/y /z ~ /`;
      assert.equal(replaceMachinePaths(text, paths), text);
      assert.deepEqual(findMachinePaths(text, paths), []);
      assert.equal(replaceMachinePaths(`${clone}/a`, paths), "a");
    });
  }

  it("finds nothing at all for a clone at / without a home directory", () => {
    const paths = machinePaths("/", "/", {});
    assert.deepEqual(paths, { clone: [], home: [] });
    assert.equal(replaceMachinePaths("/usr/x", paths), "/usr/x");
    assert.deepEqual(findMachinePaths("/usr/x", paths), []);
  });

  it("knows a clone by its link and by its real path, from the directory winch was started in or from PWD", () => {
    for (const paths of [
      machinePaths(clone, join(cloneLink, "src"), {}),
      machinePaths(clone, join(clone, "src"), { PWD: join(cloneLink, "src") }),
    ]) {
      assert.deepEqual([...paths.clone].sort(), [cloneLink, clone].sort());
      for (const form of [clone, cloneLink]) {
        assert.equal(
          replaceMachinePaths(`${form}/src/a.ts:1`, paths),
          "src/a.ts:1",
        );
        assert.equal(findMachinePaths(`${form}/src/a.ts:1`, paths).length, 1);
      }
    }
  });

  it("knows the home directory by both forms, and the clone under each", () => {
    const paths = machinePaths(clone, clone, { HOME: `${homeLink}/` });
    for (const form of [home, homeLink]) {
      assert.equal(replaceMachinePaths(`${form}/x`, paths), "~/x");
      assert.equal(replaceMachinePaths(`${form}/dev/app/x`, paths), "x");
    }
  });

  it("knows a name with an accent in the form given and in both Unicode forms", () => {
    const composed = "/Users/jos\u00e9";
    const decomposed = "/Users/jose\u0301";
    for (const [known, written] of [
      [composed, decomposed],
      [decomposed, composed],
    ] as const) {
      const paths = machinePaths(`${known}/app`, "/", { HOME: known });
      for (const form of [known, written]) {
        assert.equal(replaceMachinePaths(`${form}/x`, paths), "~/x");
        assert.equal(replaceMachinePaths(`${form}/app/x`, paths), "x");
        assert.equal(findMachinePaths(`${form}/x`, paths).length, 1);
      }
      // Without the accent it is another name.
      assert.deepEqual(findMachinePaths("/Users/jose/x", paths), []);
    }
  });

  it("takes nothing from a PWD that names another directory", () => {
    const paths = machinePaths(clone, clone, { PWD: home });
    assert.deepEqual(paths.clone, [clone]);
  });
});

interface World {
  r: Repos;
  tracker: FaultyTracker;
  host: MemoryHost;
}

/** A check that prints the line of the issue's second case, with the clone's own path. */
const WARNS = `printf '  %s/.venv/lib/python3.13/site-packages/rq/job.py:888: DeprecationWarning: old\\n' "$(pwd)"`;

function world(check = WARNS): World {
  const r = makeRepos({
    [SETUP_PATH]: `${MAIN_SETUP}checks: [${JSON.stringify(check)}]\nlimits: { rounds: 3, fix-attempts: 2 }\n`,
  });
  repos.push(r);
  return { r, tracker: trackerWith(), host: new MemoryHost() };
}

const APPROVE =
  "# Review\n\nVerdict: approve\n\n## Ran\n\n- nothing\n\n## Findings\n\nnone\n";

const TURNS: Record<string, Turn[]> = {
  plan: [{ phases: 1 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
  review: [{ review: APPROVE }],
};

async function runIn(
  w: World,
  turns: Record<string, Turn[]> = {},
  extra: Partial<Context> = {},
  args = ["run", "1"],
) {
  let stdout = "";
  let stderr = "";
  const agent = runAgent(scratch, { ...TURNS, ...turns });
  const code = await run(
    args,
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    {
      cwd: w.r.work,
      env: envWith(agent.bin, { HOME: w.r.root }),
      tracker: () => w.tracker,
      host: () => w.host,
      ...extra,
    },
  );
  return { code, stdout, stderr, agent };
}

/** The replacement bypassed: what reaches the checks is what the agent and the checks wrote. */
const BYPASSED: Partial<Context> = { replacePaths: (text) => text };

/** Where a refused text is kept, in the clone's git directory, by the step's place. */
const REFUSED = (at: string) =>
  `.git/winch/unfinished/1/${at}/refused-artifact.txt`;

/** A rendered body as the plain text it shows, as far as paths go. */
function shown(body: string | undefined): string {
  assert.ok(body !== undefined);
  return body.replaceAll("\\", "");
}

function assertNoPath(w: World, text: string, what: string): void {
  assert.ok(!text.includes(w.r.work), `${what} names the clone`);
  assert.ok(!text.includes(w.r.root), `${what} names the home directory`);
}

function originTip(w: World): string {
  return git(w.r.origin, "rev-parse", `refs/heads/${BRANCH}`);
}

/** Every text the branch on origin ever held in the item folder, in every commit of it. */
function historyOnOrigin(w: World): string {
  return git(w.r.origin, "log", "-p", `main..${BRANCH}`, "--", ITEM_DIR);
}

function comments(w: World): string {
  return w.tracker
    .comments("1")
    .map((comment) => String(comment.body))
    .join("\n");
}

describe("winch run without a path of the machine (#95)", () => {
  it("commits phases/1.md with the path a check printed from the repository root, made relative, and opens the pull request without it", async () => {
    const w = world();
    const result = await runIn(w);
    assert.equal(result.code, 0, result.stderr);
    const phase = onOrigin(w.r, `${ITEM_DIR}/phases/1.md`);
    assert.match(
      phase,
      /(?<!\/)\.venv\/lib\/python3\.13\/site-packages\/rq\/job\.py:888/,
    );
    assertNoPath(w, phase, "it");
    // The body does not copy the checks of the phase file (#18), so it holds no path of them.
    const body = shown(w.host.pulls[0]?.body);
    assert.doesNotMatch(body, /site-packages/);
    assertNoPath(w, body, "it");
  });

  it("replaces a path a test runner printed right after a progress dot", async () => {
    const w = world(WARNS.replace("'  %s", "'.%s"));
    const result = await runIn(w);
    assert.equal(result.code, 0, result.stderr);
    const phase = onOrigin(w.r, `${ITEM_DIR}/phases/1.md`);
    assert.match(
      phase,
      /\. \.venv\/lib\/python3\.13\/site-packages\/rq\/job\.py:888/,
    );
    assertNoPath(w, phase, "it");
    const body = shown(w.host.pulls[0]?.body);
    assert.doesNotMatch(body, /site-packages/);
    assertNoPath(w, body, "it");
  });

  it("replaces both forms of a clone winch was started in through a link", async () => {
    const w = world();
    const link = join(w.r.root, "link");
    symlinkSync(w.r.work, link);
    const result = await runIn(
      w,
      {
        plan: [{ phases: 1, endState: `it holds: ${link}/src/a.ts:1` }],
        phase: [{ conditions: [`- it holds: ${link}/src/a.ts:1`] }],
      },
      { cwd: link },
    );
    assert.equal(result.code, 0, result.stderr);
    const phase = onOrigin(w.r, `${ITEM_DIR}/phases/1.md`);
    assert.match(phase, /it holds: src\/a\.ts:1$/m);
    assert.match(phase, /(?<!\/)\.venv\/lib\/python3\.13\/\S+:888/);
    // The body holds the plan's End state, not the text of the phase file (#18).
    const body = shown(w.host.pulls[0]?.body);
    assert.match(body, /it holds: src\/a\.ts:1$/m);
    for (const text of [phase, body]) {
      assert.ok(!text.includes(link));
      assertNoPath(w, text, "it");
    }
  });

  it("replaces what the agent of each step quotes, in every committed file and everything published from it", async () => {
    const w = world("true");
    const quote = (name: string) =>
      `location: '${w.r.work}/test/${name}.test.ts:57:3', at file://${w.r.work}/src/${name}.ts:1:2, log ${w.r.root}/logs/${name}.log, file://${w.r.root}/lib/${name}.mjs`;
    const expected = (name: string) =>
      `location: 'test/${name}.test.ts:57:3', at src/${name}.ts:1:2, log ~/logs/${name}.log, ~/lib/${name}.mjs`;
    const finding = (status: string, name: string) =>
      `### F1. critical — The sum is off — status: ${status}\n\nWhere: src/a.ts:1\nWhat: ${quote(name)}\nEvidence: seen\nFix: add\n`;
    const result = await runIn(w, {
      plan: [{ phases: 1, endState: quote("plan") }],
      "plan-review": [
        {
          review: `# Plan review\n\n${quote("plan-review")}\n\nVerdict: approve\n\n## Findings\n\nnone\n`,
        },
      ],
      phase: [{ conditions: [`- it holds: ${quote("phase")}`] }],
      review: [
        {
          review: `# Review\n\nVerdict: request-changes\n\n## Ran\n\n- nothing\n\n## Findings\n\n${finding("open", "review")}`,
        },
        {
          review: `# Review\n\nVerdict: approve\n\n## Ran\n\n- ${quote("ran")}\n\n## Findings\n\n${finding("withdrawn", "review")}`,
        },
      ],
      fix: [{ decisions: { 1: `disagree — ${quote("fix")}` } }],
    });
    assert.equal(result.code, 0, result.stderr);
    for (const [file, names] of [
      ["plan.md", ["plan"]],
      ["plan-review.md", ["plan-review"]],
      ["phases/1.md", ["phase"]],
      ["review.md", ["review", "fix"]],
    ] as const) {
      const text = onOrigin(w.r, `${ITEM_DIR}/${file}`);
      for (const name of names) assert.ok(text.includes(expected(name)), text);
    }
    assertNoPath(w, historyOnOrigin(w), "the branch");
    const pull = w.host.pulls[0];
    const body = shown(pull?.body);
    assert.ok(body.includes(expected("plan")), body);
    // The body does not copy the phase file (#18): the phase's quote is in the file only.
    assert.ok(!body.includes(expected("phase")), body);
    assertNoPath(w, body, "the pull request's body");
    const written = (pull?.comments ?? []).map(({ body: b }) => shown(b));
    assert.ok(written.some((text) => text.includes(expected("ran"))));
    assertNoPath(w, written.join("\n"), "a comment");
    assertNoPath(w, comments(w), "a comment on the item");
    // The admission names the plan the branch holds, whose paths are replaced.
    const record: ExecutionRecord = JSON.parse(
      onOrigin(w.r, `${ITEM_DIR}/execution-record.json`),
    );
    assert.equal(
      record.admission?.planSha256,
      createHash("sha256")
        .update(`${onOrigin(w.r, `${ITEM_DIR}/plan.md`)}\n`)
        .digest("hex"),
    );
  });

  it("replaces the paths of a question that stops the run, in the committed plan and in the comment", async () => {
    const w = world();
    const result = await runIn(w, {
      plan: [{ questions: [`May ${w.r.root}/shared be read?`] }],
    });
    assert.equal(result.code, 1);
    assert.match(
      onOrigin(w.r, `${ITEM_DIR}/plan.md`),
      /^- May ~\/shared be read\?$/m,
    );
    assert.match(shown(comments(w)), /May ~\/shared be read\?/);
    assertNoPath(w, comments(w), "the comment");
  });

  it("replaces a path in the message of a failure the stop posts", async () => {
    const w = world();
    const result = await runIn(
      w,
      {},
      {
        actions: {
          ...ACTIONS,
          "pull-request": async () => {
            throw new Error(`cannot read ${w.r.work}/.git/config`);
          },
        },
      },
    );
    assert.equal(result.code, 1);
    assert.match(shown(comments(w)), /failed: cannot read \.git\/config/);
    assertNoPath(w, comments(w), "the comment");
  });

  it("takes a plan that differs from the one before only in how it writes a path for stale", async () => {
    const w = world();
    const plan = (path: string) =>
      `# Plan\n\n## End state\n\nIt prints ${path}.\n\n## Phase 1 — Print\n\nIntent: print.\n\n- [C1] it prints — check: agent-command — run it\n\n## Open questions\n\nnone\n`;
    const step = (text: string) => {
      const agent = standInAgent(scratch, { artifact: "write", plan: text });
      return runIn(w, {}, { env: envWith(agent.bin, { HOME: w.r.root }) }, [
        "step",
        "plan",
        "1",
      ]);
    };
    const first = await step(plan("src/a.ts"));
    assert.equal(first.code, 0, first.stderr);
    const second = await step(plan(`${w.r.work}/src/a.ts`));
    assert.equal(second.code, 1);
    assert.match(second.stdout, /^Outcome: failed \(stale-artifact\)$/m);
  });
});

describe("texts with a path that reach winch from elsewhere (#95)", () => {
  it("takes a fix of a review.md an earlier winch committed with a path, and commits it without", async () => {
    const w = world("true");
    const finding = (status: string) =>
      `### F1. critical — The sum is off — status: ${status}\n\nWhere: src/a.ts:1\nWhat: it is off\nEvidence: seen\nFix: add\n`;
    const review = [
      {
        review: `# Review\n\nVerdict: request-changes\n\n## Ran\n\n- nothing\n\n## Findings\n\n${finding("open")}`,
      },
      {
        review: `# Review\n\nVerdict: approve\n\n## Ran\n\n- nothing\n\n## Findings\n\n${finding("fixed")}`,
      },
    ];
    const first = await runIn(w, { review, fix: [{ exit: 3 }] });
    assert.equal(first.code, 1);
    const other = cloneBranch(w.r);
    const path = `${ITEM_DIR}/review.md`;
    writeFile(
      join(other, path),
      readFileSync(join(other, path), "utf8")
        .replace("What: it is off", `What: ${w.r.work}/src/a.ts is off`)
        // The reviewer's line under no finding: the one winch compares with the committed file.
        .replace(
          "## Findings\n",
          `Decision: none for ${w.r.work}/src/b.ts\n\n## Findings\n`,
        ),
    );
    git(other, "commit", "--quiet", "-am", "As an earlier winch wrote it");
    git(other, "push", "--quiet", "origin", BRANCH);

    const next = await runIn(w, {
      review: review.slice(1),
      fix: [{ decisions: { 1: "fixed" } }],
    });
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(
      next.agent.seen().map(({ step }) => step),
      ["fix", "review"],
    );
    const history = git(
      w.r.origin,
      "log",
      "-p",
      "--format=",
      BRANCH,
      "--",
      path,
    );
    assert.match(history, /^\+What: src\/a\.ts is off$/m);
    assert.match(history, /^\+Decision: none for src\/b\.ts$/m);
  });

  it("tells the next attempt what is wrong with the text an attempt left, in words without the path", async () => {
    const w = world("true");
    const heading = (path: string) => `### F1 in ${path}/src/a.ts`;
    const stopped = await runIn(w, {
      "plan-review": [
        {
          review: `# Plan review\n\nVerdict: approve\n\n## Findings\n\n${heading(w.r.work)}\n`,
          editPlan: true,
        },
      ],
    });
    assert.equal(stopped.code, 1);
    assert.match(stopped.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    git(w.r.work, "checkout", "--quiet", "--", `${ITEM_DIR}/plan.md`);

    const next = await runIn(w);
    assert.equal(next.code, 0, next.stderr);
    const told = next.agent.seen()[0]?.reviewCheck ?? "";
    assert.ok(told.includes("### F1 in src/a.ts"), told);
    assertNoPath(w, told, "review-check.txt");
  });

  it("opens the pull request of an item whose title names a path, replaced in the body", async () => {
    const w = world("true");
    const item = await w.tracker.read("1");
    const ref = w.tracker.addItem({
      title: `Mend ${w.r.work}/src/a.ts`,
      description: item.description,
    });
    w.tracker.setSignalBy(ref, "ready", "alice", "2026-12-01T10:00:00.000Z");
    const result = await runIn(w, {}, {}, ["run", ref]);
    assert.equal(result.code, 0, result.stderr);
    const body = shown(w.host.pulls[0]?.body);
    assert.ok(body.includes("Mend src/a.ts"), body);
    assertNoPath(w, body, "the body");
  });
});

describe("the check, which does not trust the replacement (#95)", () => {
  it("commits and pushes nothing of an attempt whose file still names the clone, names file and line, and lets the next run go on", async () => {
    const w = world();
    const stopped = await runIn(w, {}, BYPASSED);
    assert.equal(stopped.code, 1);
    const line =
      1 +
      readFileSync(join(w.r.work, REFUSED("phase-1")), "utf8")
        .split("\n")
        .findIndex(
          (text) => text.includes("job.py:888: D") && text.includes(w.r.work),
        );
    assert.ok(line > 1);
    const named = `${ITEM_DIR}/phases/1.md:${line} holds the path of this clone (not repeated here)`;
    const said = stopped.stderr
      .split("\n")
      .filter((text) => text.includes(named));
    assert.ok(said.length > 0, stopped.stderr);
    for (const text of said) assertNoPath(w, text, "the message");
    assert.ok(shown(comments(w)).includes(named), comments(w));
    assertNoPath(w, comments(w), "the comment");
    assert.match(stopped.stdout, /^Outcome: failed \(machine-path\)$/m);

    // No push of it: origin has the stop and neither the phase's file nor its change.
    assert.equal(w.host.pulls.length, 0);
    assertNoPath(w, historyOnOrigin(w), "the branch");
    assert.equal(
      git(
        w.r.origin,
        "ls-tree",
        "-r",
        "--name-only",
        BRANCH,
        "--",
        "phase-1.txt",
        `${ITEM_DIR}/phases`,
      ),
      "",
    );
    const record: ExecutionRecord = JSON.parse(
      onOrigin(w.r, `${ITEM_DIR}/execution-record.json`),
    );
    assert.equal(record.stopped?.reason, "machine-path");

    const next = await runIn(w);
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(
      next.agent.seen().map(({ step }) => step),
      ["phase", "review"],
    );
    assert.equal(w.host.pulls.length, 1);
  });

  it("opens the pull request when only a phase file names the clone, since the body does not copy that file (#18)", async () => {
    const w = world("true");
    // A phase's file an earlier winch pushed with a path in it.
    const { "pull-request": _, ...before } = ACTIONS;
    assert.equal((await runIn(w, {}, { actions: before })).code, 1);
    const other = cloneBranch(w.r);
    const path = `${ITEM_DIR}/phases/1.md`;
    const text = readFileSync(join(other, path), "utf8").replace(
      "## Conditions\n\n",
      `## Conditions\n\n- at file://${w.r.work}/test/x.test.ts:57:3\n`,
    );
    writeFile(join(other, path), text);
    git(other, "commit", "--quiet", "-am", "As an earlier winch wrote it");
    git(other, "push", "--quiet", "origin", BRANCH);

    const opened = await runIn(w, {}, BYPASSED);
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(w.host.pulls.length, 1);
    const body = shown(w.host.pulls[0]?.body);
    assert.doesNotMatch(body, /x\.test\.ts/);
    assertNoPath(w, body, "the body");
    // What origin held already is not rewritten.
    assert.ok(onOrigin(w.r, path).includes(`file://${w.r.work}/test`));
  });

  it("opens no pull request whose End state still names the clone, names the line of plan.md, and opens it once the path is replaced", async () => {
    const w = world("true");
    // A clone made later, outside the home directory: the first run does not know its path.
    const later = join(mkdtempSync(join(scratch, "later-")), "clone");
    const { "pull-request": _, ...before } = ACTIONS;
    const first = await runIn(
      w,
      {
        plan: [
          { phases: 1, endState: `- at file://${later}/test/x.test.ts:57:3` },
        ],
      },
      { actions: before },
    );
    assert.equal(first.code, 1, first.stderr);
    git(w.r.root, "clone", "--quiet", "--branch", BRANCH, w.r.origin, later);
    const path = `${ITEM_DIR}/plan.md`;
    const plan = onOrigin(w.r, path);
    const line =
      1 + plan.split("\n").findIndex((l) => l.includes("test/x.test.ts"));
    assert.ok(line > 1);

    const stopped = await runIn(w, {}, { ...BYPASSED, cwd: later });
    assert.equal(stopped.code, 1);
    assert.equal(w.host.pulls.length, 0);
    const named = `${path}:${line} holds the path of this clone (not repeated here)`;
    assert.ok(stopped.stderr.includes(named), stopped.stderr);
    assert.ok(!stopped.stderr.includes(later), stopped.stderr);
    assert.ok(shown(comments(w)).includes(named), comments(w));
    assert.ok(!comments(w).includes(later), "the comment names the clone");
    assertNoPath(w, comments(w), "the comment");

    const next = await runIn(w, {}, { cwd: later });
    assert.equal(next.code, 0, next.stderr);
    assert.equal(w.host.pulls.length, 1);
    const body = shown(w.host.pulls[0]?.body);
    assert.match(body, /^- at test\/x\.test\.ts:57:3$/m);
    assert.ok(!body.includes(later), "the body names the clone");
    // What origin held already is not rewritten.
    assert.equal(onOrigin(w.r, path), plan);
  });

  it("opens no pull request whose table of phases names the clone through a phase's title, and opens it once the title is clean (#18)", async () => {
    const w = world("true");
    const later = join(mkdtempSync(join(scratch, "later-")), "clone");
    // The `1-` before the path keeps the replacement from seeing it in plan.md; the title drops it.
    const heading = `-${later}/test/x.test.ts:57:3`;
    const { "pull-request": _, ...before } = ACTIONS;
    const first = await runIn(
      w,
      { plan: [{ phases: 1, headings: { 1: heading } }] },
      { actions: before },
    );
    assert.equal(first.code, 1, first.stderr);
    git(w.r.root, "clone", "--quiet", "--branch", BRANCH, w.r.origin, later);

    const stopped = await runIn(w, {}, { cwd: later });
    assert.equal(stopped.code, 1, stopped.stderr);
    assert.equal(w.host.pulls.length, 0);
    const named =
      "the body's section 4, table row 1, column 1, holds one (not repeated here)";
    assert.ok(stopped.stderr.includes(named), stopped.stderr);
    assert.ok(!stopped.stderr.includes(later), stopped.stderr);
    assert.ok(shown(comments(w)).includes(named), comments(w));
    assert.ok(!comments(w).includes(later), "the comment names the clone");

    const path = join(later, ITEM_DIR, "plan.md");
    writeFile(
      path,
      readFileSync(path, "utf8").replace(
        `## Phase 1${heading}`,
        "## Phase 1 — Part 1",
      ),
    );
    git(later, "commit", "--quiet", "-am", "Take the path out of the title");
    git(later, "push", "--quiet", "origin", BRANCH);
    const next = await runIn(w, {}, { cwd: later });
    assert.equal(next.code, 0, next.stderr);
    assert.equal(w.host.pulls.length, 1);
    const body = shown(w.host.pulls[0]?.body);
    assert.match(body, /^\| 1: Part 1 \|/m);
    assert.ok(!body.includes(later), "the body names the clone");
  });

  it("looks at every string of the content it is about to send (#18)", () => {
    const input = { itemDir: ITEM_DIR, plan: "# Plan\n", phases: [] };
    // Every property of the model, the optional ones too: one added later has to be filled here.
    const field: Required<Field> = { name: "Item", value: "1" };
    const table: Required<Table> = {
      columns: ["Phase", "File"],
      rows: [["1", "phases/1.md"]],
    };
    const section: Required<Section> = {
      heading: "Phases",
      lines: ["ok"],
      table,
      collapsed: false,
    };
    const template: Required<CommentContent> = {
      title: "t",
      fields: [field],
      sections: [{ heading: "End state", lines: [] }, section],
    };
    const leaves = (value: unknown, at: string[] = []): string[][] =>
      typeof value === "string"
        ? [at]
        : typeof value === "object" && value !== null
          ? Object.entries(value).flatMap(([key, inner]) =>
              leaves(inner, [...at, key]),
            )
          : [];
    const found = Object.fromEntries(
      leaves(template).map((at) => {
        const body = structuredClone(template);
        let holder = body as unknown as Record<string, unknown>;
        for (const key of at.slice(0, -1)) {
          holder = holder[key] as Record<string, unknown>;
        }
        holder[at.at(-1) as string] = "see /Users/al/x";
        return [at.join("."), machinePathsInBody(body, input, AL)];
      }),
    );
    assert.deepEqual(found, {
      title: ["the body's title holds one"],
      "fields.0.name": ["the body's field 1 holds one"],
      "fields.0.value": ["the body's field 1 holds one"],
      "sections.0.heading": ["the heading of the body's section 1 holds one"],
      "sections.1.heading": ["the heading of the body's section 2 holds one"],
      "sections.1.lines.0": ["the body's section 2, line 1, holds one"],
      "sections.1.table.columns.0": [
        "the body's section 2, table column 1, holds one",
      ],
      "sections.1.table.columns.1": [
        "the body's section 2, table column 2, holds one",
      ],
      "sections.1.table.rows.0.0": [
        "the body's section 2, table row 1, column 1, holds one",
      ],
      "sections.1.table.rows.0.1": [
        "the body's section 2, table row 1, column 2, holds one",
      ],
    });
  });

  it("names the place in the body when no line of the item's files is the source", () => {
    const input = { itemDir: ITEM_DIR, plan: "# Plan\n", phases: [] };
    const body = (lines: string[], title = "t") => ({
      title,
      fields: [{ name: "Item", value: "1" }],
      sections: [
        { heading: "End state", lines: [] },
        { heading: "Phase 1", lines },
      ],
    });
    assert.deepEqual(
      machinePathsInBody(body(["ok", "see /Users/al/x"]), input, AL),
      ["the body's section 2, line 2, holds one"],
    );
    assert.deepEqual(machinePathsInBody(body([], "/Users/al/x"), input, AL), [
      "the body's title holds one",
    ]);
    assert.deepEqual(machinePathsInBody(body(["~/x"]), input, AL), []);
    assert.deepEqual(
      machinePathsInBody(
        body(["see /Users/al/dev/app/verylo …"]),
        { ...input, plan: "# Plan\n\nsee /Users/al/dev/app/verylong/name\n" },
        AL,
      ),
      [`${ITEM_DIR}/plan.md:3 holds the path of this clone`],
    );
  });

  it("pushes no commit whose item files name the clone or the home directory, also under a later commit that took the path out", () => {
    const w = world();
    const { work, root, origin } = w.r;
    git(work, "switch", "--quiet", "-c", BRANCH);
    const commit = (path: string, text: string): string => {
      writeFile(join(work, path), text);
      git(work, "add", "--force", path);
      git(work, "commit", "--quiet", "-m", `Write ${path}`);
      return git(work, "rev-parse", "HEAD");
    };
    const check = {
      itemDir: ITEM_DIR,
      paths: machinePaths(work, work, { HOME: root }),
      onOrigin: [git(work, "rev-parse", "origin/main")],
    };
    const push = (id: string) => pushBranch(work, BRANCH, id, check, gitEnv);
    const onRemote = () =>
      git(
        origin,
        "for-each-ref",
        "--format=%(objectname)",
        `refs/heads/${BRANCH}`,
      );

    // The item's own text and files outside the item folder are not the check's.
    commit(`${ITEM_DIR}/requirements.md`, `See ${work}/src\n`);
    commit("src/outside.ts", `// ${work}/src\n`);
    const clean = commit(`${ITEM_DIR}/plan.md`, "# Plan\n/usr/lib/x\n");
    push(clean);
    assert.equal(onRemote(), clean);

    const bad = commit(
      `${ITEM_DIR}/phases/1.md`,
      `# Phase\n\nat file://${work}/a.ts:1\nlog ${root}/x.log\n`,
    );
    const later = commit(`${ITEM_DIR}/phases/1.md`, "# Phase\n\nat a.ts:1\n");
    for (const id of [bad, later]) {
      assert.throws(
        () => push(id),
        (error: Error) => {
          const at = `${ITEM_DIR}/phases/1.md`;
          const where = `in commit ${bad.slice(0, 12)}`;
          assert.ok(
            error.message.includes(
              `${at}:3 holds the path of this clone ${where}, ${at}:4 holds the home directory ${where} (not repeated here)`,
            ),
            error.message,
          );
          assertNoPath(w, error.message, "the message");
          return true;
        },
      );
      assert.equal(onRemote(), clean);
    }

    // What origin holds is not looked at again.
    git(work, "push", "--quiet", "origin", `${later}:refs/heads/${BRANCH}`);
    check.onOrigin.push(later);
    const last = commit(`${ITEM_DIR}/plan.md`, "# Plan 2\n");
    push(last);
    assert.equal(onRemote(), last);
  });

  it("starts nothing on a branch whose commits in this clone name the clone, and goes on once they are dropped", async () => {
    const w = world();
    const { "pull-request": _, ...before } = ACTIONS;
    assert.equal((await runIn(w, {}, { actions: before })).code, 1);
    const tip = originTip(w);
    const path = `${ITEM_DIR}/plan.md`;
    writeFile(
      join(w.r.work, path),
      `${readFileSync(join(w.r.work, path), "utf8")}\nSee ${w.r.work}/src.\n`,
    );
    git(w.r.work, "commit", "--quiet", "-am", "By hand");
    const id = git(w.r.work, "rev-parse", "HEAD");
    for (const args of [
      ["run", "1"],
      ["step", "plan", "1"],
    ]) {
      const refused = await runIn(w, {}, {}, args);
      assert.equal(refused.code, 1);
      assert.match(
        refused.stderr,
        new RegExp(
          `plan\\.md:\\d+ holds the path of this clone in commit ${id.slice(0, 12)} \\(not repeated here\\)\\. Nothing was started`,
        ),
      );
      assertNoPath(w, refused.stderr, "the message");
      assert.deepEqual(refused.agent.seen(), []);
      assert.equal(originTip(w), tip);
      assert.equal(w.host.pulls.length, 0);
    }
    // The refusal comes before winch enters the branch, so a person may be anywhere.
    git(w.r.work, "switch", "--quiet", "--force", "main");
    const main = git(w.r.work, "rev-parse", "main");
    const { stderr } = await runIn(w);
    assert.ok(
      stderr.includes(`First git switch ${BRANCH}, `) &&
        stderr.includes(`(git reset --hard origin/${BRANCH})`),
      stderr,
    );
    git(w.r.work, "switch", "--quiet", BRANCH);
    git(w.r.work, "reset", "--quiet", "--hard", `origin/${BRANCH}`);
    assert.equal(git(w.r.work, "rev-parse", "main"), main);
    const next = await runIn(w);
    assert.equal(next.code, 0, next.stderr);
    assert.equal(w.host.pulls.length, 1);
  });

  it("does not push a path again after its branch was deleted on origin, whatever the clone's remote-tracking ref says", async () => {
    const w = world();
    const { "pull-request": _, ...before } = ACTIONS;
    assert.equal((await runIn(w, {}, { actions: before })).code, 1);
    const path = `${ITEM_DIR}/plan.md`;
    writeFile(
      join(w.r.work, path),
      `${readFileSync(join(w.r.work, path), "utf8")}\nSee ${w.r.work}/src.\n`,
    );
    git(w.r.work, "commit", "--quiet", "-am", "By hand");
    git(w.r.work, "push", "--quiet", "origin", BRANCH);
    git(w.r.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
    assert.equal(
      git(w.r.work, "rev-parse", `origin/${BRANCH}`),
      git(w.r.work, "rev-parse", BRANCH),
    );
    const branches = () =>
      git(
        w.r.origin,
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads",
      );

    const refused = await runIn(w);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /plan\.md:\d+ holds the path of this clone/);
    assert.ok(
      refused.stderr.includes(
        "(git reset --hard origin/main; the next run takes the item again)",
      ),
      refused.stderr,
    );
    assert.deepEqual(refused.agent.seen(), []);
    assert.equal(branches(), "main");

    git(w.r.work, "reset", "--quiet", "--hard", "origin/main");
    const next = await runIn(w);
    assert.equal(next.code, 0, next.stderr);
    assertNoPath(w, historyOnOrigin(w), "the branch");
  });

  it("looks at where a link points and at what a merge commit changed, and refuses what it cannot look into", () => {
    const w = world();
    const { work, root } = w.r;
    const main = git(work, "rev-parse", "origin/main");
    const check = {
      itemDir: ITEM_DIR,
      paths: machinePaths(work, work, { HOME: root }),
      onOrigin: [main],
    };
    const refusal = (id: string): string => {
      let message = "";
      assert.throws(
        () => pushBranch(work, BRANCH, id, check, gitEnv),
        (error: Error) => {
          message = error.message;
          return true;
        },
      );
      assertNoPath(w, message, "the message");
      assert.equal(git(w.r.origin, "for-each-ref", `refs/heads/${BRANCH}`), "");
      return message;
    };
    const start = (name: string) =>
      git(work, "switch", "--quiet", "--force-create", name, main);
    const commit = (message: string) => {
      git(work, "commit", "--quiet", "-m", message);
      return git(work, "rev-parse", "HEAD");
    };
    const write = (path: string, text: string) => {
      writeFile(join(work, path), text);
      git(work, "add", "--force", path);
    };

    start("link");
    mkdirSync(join(work, ITEM_DIR), { recursive: true });
    symlinkSync(`${work}/a.ts`, join(work, ITEM_DIR, "a.ts"));
    git(work, "add", "--force", ITEM_DIR);
    assert.ok(
      refusal(commit("A link")).includes(
        `the target of the link ${ITEM_DIR}/a.ts:1 holds the path of this clone`,
      ),
    );

    // As index entries: not every file system takes such a name, and a submodule needs no files.
    const blob = git(work, "rev-parse", "origin/main:.winch/setup.yaml");
    for (const [entry, why] of [
      [
        `100644 ${blob}\t${ITEM_DIR}/caf\xe9.md\0`,
        /has a name that is not UTF-8/,
      ],
      [
        `160000 ${main}\t${ITEM_DIR}/sub\0`,
        /sub is a submodule, which winch cannot look into/,
      ],
    ] as const) {
      start("entry");
      execFileSync("git", ["update-index", "-z", "--index-info"], {
        cwd: work,
        env: gitEnv,
        input: Buffer.from(entry, "latin1"),
      });
      assert.match(refusal(commit("An entry")), why);
    }

    start("side");
    write(`${ITEM_DIR}/plan.md`, "# Plan\n\nside\n");
    commit("Side");
    start("merged");
    write(`${ITEM_DIR}/plan.md`, "# Plan\n\nmine\n");
    commit("Mine");
    git(work, "merge", "--quiet", "--no-commit", "-s", "ours", "side");
    write(`${ITEM_DIR}/plan.md`, `# Plan\n\nsee ${work}/a.ts\n`);
    const merge = commit("Merge");
    assert.ok(
      refusal(merge).includes(
        `${ITEM_DIR}/plan.md:3 holds the path of this clone in commit ${merge.slice(0, 12)}`,
      ),
    );
  });

  it("takes the same plan from the attempt after a refused one, and keeps the refused text for a person until then", async () => {
    const w = world();
    const plan = `# Plan\n\n## End state\n\nIt prints ${w.r.work}/src/a.ts.\n\n## Phase 1 — Print\n\nIntent: print.\n\n- [C1] it prints — check: agent-command — run it\n\n## Open questions\n\nnone\n`;
    const agent = standInAgent(scratch, { artifact: "write", plan });
    const step = (extra: Partial<Context> = {}) =>
      runIn(w, {}, { env: envWith(agent.bin, { HOME: w.r.root }), ...extra }, [
        "step",
        "plan",
        "1",
      ]);
    const kept = join(w.r.work, REFUSED("plan"));
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const refused = await step(BYPASSED);
      assert.equal(refused.code, 1);
      assert.match(refused.stdout, /^Outcome: failed \(machine-path\)$/m);
      assert.match(refused.stderr, /plan\.md:5 holds the path of this clone/);
      assert.match(
        readFileSync(kept, "utf8").split("\n")[4] ?? "",
        /^It prints \/.*\/src\/a\.ts\.$/,
      );
      assert.ok(!existsSync(join(w.r.work, ITEM_DIR, "plan.md")));
    }
    const next = await step();
    assert.equal(next.code, 0, next.stderr);
    assert.match(
      onOrigin(w.r, `${ITEM_DIR}/plan.md`),
      /^It prints src\/a\.ts\.$/m,
    );
    assert.ok(!existsSync(kept));
  });

  it("puts the committed review.md back after a refused fix, and goes on from it", async () => {
    const w = world("true");
    const finding = (status: string) =>
      `### F1. critical — The sum is off — status: ${status}\n\nWhere: src/a.ts:1\nWhat: it is off\nEvidence: seen\nFix: add\n`;
    const review = (verdict: string, status: string) => ({
      review: `# Review\n\nVerdict: ${verdict}\n\n## Ran\n\n- nothing\n\n## Findings\n\n${finding(status)}`,
    });
    const first = await runIn(w, {
      review: [review("request-changes", "open")],
      fix: [{ exit: 3 }],
    });
    assert.equal(first.code, 1);
    const path = `${ITEM_DIR}/review.md`;
    const committed = onOrigin(w.r, path);

    const decisions = { 1: `disagree — ${w.r.work}/src/a.ts is right` };
    const refused = await runIn(w, { fix: [{ decisions }] }, BYPASSED);
    assert.equal(refused.code, 1);
    assert.match(refused.stdout, /^Outcome: failed \(machine-path\)$/m);
    assert.equal(
      readFileSync(join(w.r.work, path), "utf8").trimEnd(),
      committed.trimEnd(),
    );
    assert.equal(git(w.r.work, "status", "--porcelain"), "");

    const next = await runIn(w, {
      fix: [{ decisions }],
      review: [review("approve", "withdrawn")],
    });
    assert.equal(next.code, 0, next.stderr);
    assertNoPath(w, historyOnOrigin(w), "the branch");
  });

  it("puts the committed plan.md back after a refused plan", async () => {
    const w = world();
    const step = (path: string, extra: Partial<Context> = {}) => {
      const plan = `# Plan\n\n## End state\n\nIt prints ${path}.\n\n## Phase 1 — Print\n\nIntent: print.\n\n- [C1] it prints — check: agent-command — run it\n\n## Open questions\n\nnone\n`;
      const agent = standInAgent(scratch, { artifact: "write", plan });
      const env = envWith(agent.bin, { HOME: w.r.root });
      return runIn(w, {}, { env, ...extra }, ["step", "plan", "1"]);
    };
    const first = await step("src/a.ts");
    assert.equal(first.code, 0, first.stderr);
    const refused = await step(`${w.r.work}/src/b.ts`, BYPASSED);
    assert.equal(refused.code, 1);
    assert.match(refused.stdout, /^Outcome: failed \(machine-path\)$/m);
    const path = `${ITEM_DIR}/plan.md`;
    assert.equal(
      readFileSync(join(w.r.work, path), "utf8").trimEnd(),
      onOrigin(w.r, path).trimEnd(),
    );
    assert.equal(git(w.r.work, "status", "--porcelain", "--", path), "");
  });

  it("refuses the file of a stopped phase that still names the clone", async () => {
    const w = world("true");
    const stopped = await runIn(
      w,
      { phase: [{ stop: `Who owns ${w.r.work}/src?` }] },
      BYPASSED,
    );
    assert.equal(stopped.code, 1);
    const record: ExecutionRecord = JSON.parse(
      onOrigin(w.r, `${ITEM_DIR}/execution-record.json`),
    );
    assert.equal(record.stopped?.reason, "machine-path");
    assertNoPath(w, historyOnOrigin(w), "the branch");
  });

  /** A tracker that puts the link into the pull request's body, as the GitHub adapter does. */
  class Linking extends FaultyTracker {
    /** What a person wrote in place of winch's body; null for winch's own. */
    body: string | null = null;
    written = () => "";
    sent: string[] = [];
    override async linkPullRequest(
      ...args: Parameters<FaultyTracker["linkPullRequest"]>
    ) {
      const body = `${this.body ?? this.written()}\n\nCloses #1`;
      args[2]?.(body);
      this.sent.push(body);
      return super.linkPullRequest(...args);
    }
  }

  async function linking(w: World): Promise<Linking> {
    const tracker = new Linking(w.tracker.options);
    const item = await w.tracker.read("1");
    const ref = tracker.addItem({
      title: item.title,
      description: item.description,
    });
    tracker.setSignalBy(ref, "ready", "alice", "2026-12-01T10:00:00.000Z");
    tracker.written = () => String(w.host.pulls[0]?.body);
    w.tracker = tracker;
    return tracker;
  }

  it("links the pull request whose body holds texts the replacement leaves as they are", async () => {
    const w = world("true");
    const tracker = await linking(w);
    const left = [
      `https://x.test/@scope${w.r.root}/x`,
      `/mnt/node@22${w.r.root}/x`,
    ];
    const result = await runIn(w, {
      plan: [
        {
          phases: 1,
          endState: left.map((text) => `- it holds: ${text}`).join("\n"),
        },
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(tracker.sent.length, 1);
    const sent = w.host.shownBody(tracker.sent[0] as string);
    for (const text of left) assert.ok(sent.includes(text), sent);
  });

  it("stops when the link would send a body that names the clone, and names the body's line", async () => {
    const w = world("true");
    const tracker = await linking(w);
    // Markdown's escapes do not hide the path from the check.
    tracker.body = `By hand.\nSee ${w.r.work.replaceAll("-", "\\-")}/src`;
    const stopped = await runIn(w);
    assert.equal(stopped.code, 1);
    assert.deepEqual(tracker.sent, []);
    assert.match(
      stopped.stderr,
      /the pull request's body:2 holds the path of this clone \(not repeated here\)/,
    );
    assert.match(
      comments(w).replaceAll("\\", ""),
      /Edit the body of \S+ on the code host and take the path out of the line named/,
    );
    tracker.body = "By hand.\nSee src";
    const next = await runIn(w);
    assert.equal(next.code, 0, next.stderr);
    assert.equal(tracker.sent.length, 1);
    assert.equal(w.host.pulls.length, 1);
  });

  it("gives the GitHub adapter's new body to the check before it is sent", async () => {
    const url = "https://api.github.com/repos/acme/widgets";
    const sent: string[] = [];
    const tracker = new GitHubTracker({
      owner: "acme",
      repo: "widgets",
      signals: {
        ready: { label: "r" },
        run: { label: "u" },
        "needs-human": { label: "n" },
      },
      env: { GITHUB_TOKEN: "test-token" },
      fetch: async (input, init) => {
        const address = String(input);
        sent.push(`${init?.method ?? "GET"} ${address.slice(url.length)}`);
        return Response.json(
          address.endsWith("/issues/1")
            ? { number: 1, url: `${url}/issues/1`, title: "t", state: "open" }
            : {
                number: 12,
                url: `${url}/pulls/12`,
                body: "By hand.",
                base: { ref: "main", repo: { default_branch: "main" } },
              },
        );
      },
    });
    const pull = { url: "https://github.com/acme/widgets/pull/12" };
    const seen: string[] = [];
    await assert.rejects(
      tracker.linkPullRequest("1", pull, (body) => {
        seen.push(body);
        throw new Error("refused");
      }),
      /^Error: refused$/,
    );
    assert.deepEqual(seen, ["By hand.\n\nCloses #1"]);
    assert.deepEqual(sent, ["GET /issues/1", "GET /pulls/12"]);
    await tracker.linkPullRequest("1", pull, () => {});
    assert.equal(sent.at(-1), "PATCH /pulls/12");
  });
});
