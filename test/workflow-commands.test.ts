import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { run } from "../src/main.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { withoutCommands } from "../src/workflow-commands.ts";
import { makeRepos, type Repos } from "./helpers/git-repo.ts";
import { allowing, MAIN_SETUP } from "./helpers/setups.ts";
import { standInAgent } from "./helpers/standin-agent.ts";
import { ACTOR, envWith, step } from "./helpers/step-run.ts";

// #76, point 2: the runner of GitHub Actions reads a line that starts with `::`, after white
// space, as a workflow command; text from outside that winch prints on stderr starts none.

const scratch = mkdtempSync(join(tmpdir(), "winch-workflow-commands-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

/** The lines as the runner splits them: at `\n`, `\r` or both. */
function commandLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/).filter((line) => /^\s*::/.test(line));
}

function written(...writes: string[]): string {
  let out = "";
  const write = withoutCommands((text) => {
    out += text;
  });
  for (const text of writes) write(text);
  return out;
}

describe("no workflow command from winch's stderr (#76)", () => {
  it("puts a space between the colons of a line that starts with ::", () => {
    assert.equal(written("a text\n::warning::x\n"), "a text\n: :warning::x\n");
    assert.equal(written("::error::y"), ": :error::y");
  });

  it("catches a line after a carriage return, after white space, and :: split over two writes", () => {
    for (const writes of [
      ["one\r::warning::x\n"],
      ["one\r\n::warning::x\n"],
      ["  \t::warning::x\n"],
      [" ::warning::x\n"],
      ["one\n", "::warning::x\n"],
      ["one\n:", ":warning::x\n"],
      ["one\n  ", ":", ":warning::x\n"],
      [":\n::warning::x\n"],
      ["a\n:", "\r::warning::x\n"],
    ]) {
      const out = written(...writes);
      assert.deepEqual(commandLines(out), [], JSON.stringify(writes));
      assert.equal(
        out.replace(": :", "::"),
        writes.join(""),
        JSON.stringify(writes),
      );
    }
  });

  it("leaves every other text as it is", () => {
    for (const text of [
      "winch run: item 1 waits: a reason\n",
      "a line with :: inside\n",
      ": one colon\n",
      ": :already apart\n",
      "",
      "no line break at the end",
    ]) {
      assert.equal(written(text), text);
    }
  });

  it("takes :: apart on the stderr of a command other than winch step too", async () => {
    let stderr = "";
    const code = await run(
      ["run", "1", "--until", "x\n::warning::x"],
      {
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
        },
      },
      { cwd: scratch, env: {} },
    );
    assert.equal(code, 2);
    assert.match(stderr, /^: :warning::x, which is no station; /m);
    assert.deepEqual(commandLines(stderr), []);
  });

  it("keeps a line break followed by ::warning::x in an agent's words out of the runner's commands", async () => {
    const r = makeRepos({ [SETUP_PATH]: allowing(MAIN_SETUP, [ACTOR]) });
    repos.push(r);
    const agent = standInAgent(scratch, {
      artifact: "write",
      exitCode: 3,
      stderr: "the item says\n::warning::x\n",
    });
    const result = await step(r.work, envWith(agent.bin));
    assert.equal(result.code, 1);
    // The agent's words reach stderr, with the command taken apart.
    assert.match(result.stderr, /^the item says$/m);
    assert.match(result.stderr, /^: :warning::x$/m);
    assert.deepEqual(commandLines(result.stderr), []);
  });
});
