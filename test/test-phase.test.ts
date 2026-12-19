import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { phaseFiles, SLOW } from "../scripts/test-phase.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const scripts: Record<string, string> = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
).scripts;

describe("the phase's tests leave out only the files they name (#149)", () => {
  it("names only files that exist", () => {
    for (const file of SLOW) assert.ok(existsSync(join(root, file)), file);
  });

  it("runs every other test file, a new one included", () => {
    const all = readdirSync(join(root, "test"), {
      recursive: true,
      encoding: "utf8",
    })
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => `test/${name.split(sep).join("/")}`)
      .sort();
    assert.deepEqual(
      phaseFiles(root),
      all.filter((file) => !SLOW.includes(file)),
    );
    assert.ok(phaseFiles(root).includes("test/metrics-ci.test.ts"));
    assert.ok(phaseFiles(root).includes("test/test-phase.test.ts"));
  });

  it("runs a new file in a subfolder, and fails when one of its tests fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "winch-test-phase-"));
    try {
      const fails =
        'import { it } from "node:test";\nit("fails", () => {\n  throw new Error("on purpose");\n});\n';
      mkdirSync(join(dir, "test", "sub"), { recursive: true });
      writeFileSync(join(dir, "test", "sub", "new.test.ts"), fails);
      writeFileSync(join(dir, "test", "run.test.ts"), fails);
      assert.deepEqual(phaseFiles(dir), ["test/sub/new.test.ts"]);
      const env: NodeJS.ProcessEnv = { ...process.env };
      // Set by the runner for the files it starts; a run nested in it must report on its own.
      delete env.NODE_TEST_CONTEXT;
      const run = () =>
        spawnSync(
          process.execPath,
          [join(root, "scripts", "test-phase.ts"), dir],
          { encoding: "utf8", env },
        );
      const red = run();
      assert.equal(red.status, 1, red.stdout + red.stderr);
      writeFileSync(
        join(dir, "test", "sub", "new.test.ts"),
        'import { it } from "node:test";\nit("passes", () => {});\n',
      );
      const green = run();
      assert.equal(green.status, 0, green.stdout + green.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves the full check as it was", () => {
    assert.equal(
      scripts.test,
      'node --test --test-concurrency=2 "test/**/*.test.ts"',
    );
    assert.equal(
      scripts.check,
      "npm run lint && npm run typecheck && npm test",
    );
    assert.equal(
      scripts["check:phase"],
      "npm run lint && npm run typecheck && node scripts/test-phase.ts",
    );
  });
});
