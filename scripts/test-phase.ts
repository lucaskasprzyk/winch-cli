// The test suite without its slowest files, for the checks of a winch phase on CI.
// Usage: node scripts/test-phase.ts [root]   (the tests of `npm run check:phase`; root: this clone)
// A phase runs its checks twice or more and winch runs them once more after it, all inside the
// one hour of the CI job (#149): the full suite (`npm test`) took about 14 minutes there. The
// files below are left out here only; `npm run check` still runs every file, and the pull
// request requires it. A new test file runs here unless it is added to this list.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The five slowest files, about 60% of the suite's time on 16 December (the sum of their suites'
// durations in one run of `npm test`; #140 has the same idea and an older list).
export const SLOW = [
  "test/run.test.ts",
  "test/token.test.ts",
  "test/answer.test.ts",
  "test/publish.test.ts",
  "test/fix-comment.test.ts",
];

export function phaseFiles(root: string): string[] {
  return readdirSync(join(root, "test"), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) =>
      relative(root, join(root, "test", name))
        .split(sep)
        .join("/"),
    )
    .filter((file) => !SLOW.includes(file))
    .sort();
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const root = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--test", "--test-concurrency=2", ...phaseFiles(root)],
    { cwd: root, stdio: "inherit" },
  );
  process.exit(result.status ?? 1);
}
