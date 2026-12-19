import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../src/main.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const packageVersion: string = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
).version;

// A command that runs by mistake finds no repository and no PATH there, so it can reach
// neither this clone nor the network.
const nowhere = mkdtempSync(join(tmpdir(), "winch-cli-"));
after(() => rmSync(nowhere, { recursive: true, force: true }));

async function capture(args: string[]) {
  let stdout = "";
  let stderr = "";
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
    { cwd: nowhere, env: {} },
  );
  return { code, stdout, stderr };
}

function node(...args: string[]) {
  return spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
}

describe("run", () => {
  it("prints the package version for --version", async () => {
    assert.deepEqual(await capture(["--version"]), {
      code: 0,
      stdout: `${packageVersion}\n`,
      stderr: "",
    });
  });

  it("prints usage for --help", async () => {
    const result = await capture(["--help"]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /^Usage: winch/);
  });

  it("keeps every line of --help within 80 columns (#91)", async () => {
    const result = await capture(["--help"]);
    for (const line of result.stdout.split("\n")) {
      assert.ok(
        line.length <= 80,
        `line of ${line.length} characters: ${JSON.stringify(line)}`,
      );
    }
  });

  it("rejects unknown arguments with usage on stderr", async () => {
    const result = await capture(["--nope"]);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: winch/);
  });

  it("prints usage and exits 0 wherever --help stands, and never runs a command with it (#17)", async () => {
    for (const args of [
      ["step", "plan", "--help"],
      ["step", "--help"],
      ["step", "--help", "plan"],
      ["step", "plan", "1", "--help"],
      ["check", "--help"],
    ]) {
      const result = await capture(args);
      assert.equal(result.code, 0, args.join(" "));
      assert.match(result.stdout, /^Usage: winch/, args.join(" "));
      assert.equal(result.stderr, "", args.join(" "));
    }
  });

  it("takes no other option after a command for a step name or an item (#17)", async () => {
    for (const args of [
      ["step", "plan", "--version"],
      ["step", "plan", "-1"],
      ["step", "--plan", "1"],
      ["check", "-v"],
    ]) {
      const result = await capture(args);
      assert.equal(result.code, 2, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assert.match(result.stderr, /^Usage: winch/, args.join(" "));
    }
  });

  it("rejects no arguments", async () => {
    assert.equal((await capture([])).code, 2);
  });
});

describe("entry point from source", () => {
  it("prints the package version", () => {
    const result = node("src/cli.ts", "--version");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${packageVersion}\n`);
  });
});

describe("built artifact", () => {
  const dir = mkdtempSync(join(tmpdir(), "winch-build-"));
  const outfile = join(dir, "winch.mjs");
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("is one file that prints the package version", () => {
    const build = node("scripts/build.ts", outfile);
    assert.equal(build.status, 0, build.stderr);

    const result = node(outfile, "--version");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${packageVersion}\n`);
  });

  it("prints the package version at .winch/bin/winch.mjs whatever type the target's package.json has", () => {
    const build = node("scripts/build.ts", outfile);
    assert.equal(build.status, 0, build.stderr);

    const targets: [string, string | null][] = [
      ["commonjs", '{ "type": "commonjs" }\n'],
      ["module", '{ "type": "module" }\n'],
      ["no type", '{ "name": "target" }\n'],
      ["no package.json", null],
    ];
    for (const [label, manifest] of targets) {
      const target = mkdtempSync(join(dir, "target-"));
      if (manifest !== null) {
        writeFileSync(join(target, "package.json"), manifest);
      }
      const bin = join(target, ".winch", "bin");
      mkdirSync(bin, { recursive: true });
      const program = join(bin, "winch.mjs");
      copyFileSync(outfile, program);

      const result = node(program, "--version");
      assert.equal(result.status, 0, `${label}: ${result.stderr}`);
      assert.equal(result.stdout, `${packageVersion}\n`, label);
    }
  });
});
