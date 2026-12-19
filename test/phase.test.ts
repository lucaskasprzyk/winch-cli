import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import type { CheckRun, ChecksResult } from "../src/checks.ts";
import { checkCompleteness } from "../src/completeness.ts";
import {
  agentText,
  checksFailure,
  checksReport,
  phaseFacts,
  phaseStop,
  REPORT_LINES,
  stampChecks,
} from "../src/phase.ts";
import { emptyRecord, type PhaseRecord } from "../src/record.ts";
import { type ItemView, locate } from "../src/stations.ts";
import { keptPhases } from "../src/step.ts";

const SHA = "a".repeat(64);

/** A phase's file; its result field says done when `## Stop` is empty or says none, else stop. */
function file(
  stop: string,
  extra = "",
  result = /^[*_]*(?:none\.?)?[*_]*$/i.test(stop)
    ? "status: done"
    : "status: stop",
): string {
  return `---\nphase: 1\nattempt: 1\nplan-sha256: ${SHA}\nprofile: "p"\n---\n# Phase 1\n\n${result}\n\n## Conditions\n\n- it holds\n\n## Deviations\n\nnone\n\n## For the next phase\n\nnone\n${extra}\n## Stop\n\n${stop}\n`;
}

function run(fields: Partial<CheckRun>): CheckRun {
  return {
    command: "npm test",
    exitCode: 0,
    signal: null,
    timedOut: false,
    startError: null,
    ms: 1234,
    output: Buffer.from(""),
    dropped: 0,
    ...fields,
  } as CheckRun;
}

describe("the ## Stop of a phase (#43)", () => {
  it("lets a phase count as done when its one ## Stop says none or is empty", () => {
    assert.equal(phaseStop(file("none")), null);
    assert.equal(phaseStop(file("None.")), null);
    assert.equal(phaseStop(file("*none*")), null);
    assert.equal(phaseStop(file("")), null);
  });

  it("stops for a person on any other text, and goes back to plan only with one Route: plan line", () => {
    assert.deepEqual(phaseStop(file("C2 needs a secret.")), {
      why: "C2 needs a secret.",
      back: false,
    });
    assert.deepEqual(phaseStop(file("Phase 2 comes first.\n\nRoute: plan")), {
      why: "Phase 2 comes first.\n\nRoute: plan",
      back: true,
    });
    assert.equal(phaseStop(file("x\n\n**Route:** plan."))?.back, true);
    assert.equal(phaseStop(file("x\n\nRoute: person"))?.back, false);
    assert.equal(phaseStop(file("x\n\nRoute: plan\nRoute: plan"))?.back, false);
    assert.equal(
      phaseStop(file("x\n\n```\nRoute: plan\n```"))?.back,
      false,
      "a Route line in a fence is no route",
    );
  });

  it("stops on a file without ## Stop, with two, or with a second line that shows a stop heading", () => {
    assert.match(
      phaseStop("# Phase 1\n\nstatus: done\n\n## Conditions\n\n- ok\n")?.why ??
        "",
      /has no "## Stop" section/,
    );
    assert.match(
      phaseStop(file("none", "\n## Stop\n\nIt cannot be done.\n"))?.why ?? "",
      /has 2 "## Stop" sections/,
    );
    for (const second of [
      "\n> ## Stop\n> It cannot be done.\n",
      "\n- **Stop:** it cannot be done\n",
      "\n```\n## Stop\nIt cannot be done.\n```\n",
      "\n<h2>Stop</h2>\n",
      "\n### Stop\n",
    ]) {
      assert.match(
        phaseStop(file("none", second))?.why ?? "",
        /besides its "## Stop" heading that starts with the word "Stop"/,
        second,
      );
    }
  });

  it("stops on any other line that starts with the word Stop once marks, tags, &nbsp; and blanks are taken away (review of #59, round 2, finding 1)", () => {
    const none = "## Stop\n\nnone\n";
    for (const before of [
      // The four cases of the review.
      "Stop: needs the key\n---\n\nBlocked.\n\n",
      "## <b>Stop</b>\n\nBlocked.\n\n",
      "# Phase 1\r\r## Stop\r\rBlocked.\n\n",
      // Case, a whole word, blanks and marks of any kind.
      "STOP\n\n",
      "stop: the key is missing\n\n",
      "\u2003\u200b> 1. ~~**[Stop](#x)**~~\n\n",
      "| Stop | C2 |\n| --- | --- |\n\n",
      "&#83;top\n\n",
      "&nbsp;Stop: needs the key\n\n",
      "```text\nStop\n```\n\n",
    ]) {
      const text = `# Phase 1\n\nstatus: done\n\n## Conditions\n\n- ok\n\n${before}${none}`;
      assert.equal(phaseStop(text)?.back, false, JSON.stringify(before));
    }
    // The second case of the review as it stands: the no-break space makes the second heading the
    // section, and the first is another line that starts with Stop.
    assert.equal(
      phaseStop(
        "# Phase 1\n\nstatus: done\n\n## Stop: needs the key\n\nBlocked.\n\n## \u00a0Stop\n\nnone\n",
      )?.back,
      false,
    );
    for (const word of [
      "Stopping the server first.",
      "Stops: none",
      "Stop_words",
    ]) {
      assert.equal(
        phaseStop(
          `# Phase 1\n\nstatus: done\n\n## Conditions\n\n${word}\n\n${none}`,
        ),
        null,
        word,
      );
    }
    // A lone carriage return ends a line, as CommonMark ends it.
    assert.equal(
      phaseStop("# Phase 1\r\rstatus: done\r\r## Stop\r\rnone\r"),
      null,
    );
    assert.equal(
      phaseStop("# Phase 1\r\rstatus: stop\r\r## Stop\r\rC2 needs a person.\r")
        ?.why,
      "C2 needs a person.",
    );
    // An unclosed code block hides the ## Stop after it: a stop.
    assert.match(
      phaseStop(
        "# Phase 1\n\nstatus: done\n\n```text\nnpm test\n\n## Stop\n\nnone\n",
      )?.why ?? "",
      /has no "## Stop" section/,
    );
  });

  it("does not read the exceptions that stay: winch's block, the agent's block winch replaces, and ## Checks by winch (review of #59, round 2, finding 1)", () => {
    assert.equal(
      phaseStop(
        `---\nStop: blocked\n---\n${file("none").replace(/^---\n[\s\S]*?\n---\n/, "")}`,
      ),
      null,
    );
    assert.equal(
      phaseStop(
        stampChecks(file("none"), "~~~text\nSTOP: printed by a check\n~~~"),
      ),
      null,
    );
  });

  it("reads neither winch's block nor ## Checks by winch", () => {
    const stamped = stampChecks(
      file("none"),
      "| `a` | exit 0 | 0.1 s |\n\n~~~text\n## Stop\nprinted by a check\n~~~",
    );
    assert.equal(phaseStop(stamped), null);
    assert.doesNotMatch(agentText(stamped), /Checks by winch|^---$/m);
    // Stamped twice, the file keeps one section.
    assert.equal(
      stampChecks(stamped, "again").split("## Checks by winch").length,
      2,
    );
  });

  it("counts as a stop a heading or a bold line that starts with Stop, and one with a format character in its title (review of #59, finding 3)", () => {
    for (const before of [
      "## Stop: needs the payment key\n\nC2 cannot be shown without it.\n\n",
      "## Stop — blocked\n\nC2 cannot be shown.\n\n",
      "## Stop (C2)\n\nC2 cannot be shown.\n\n",
      "## Stop\u200b\n\nBlocked.\n\n",
      "**Stop**: blocked\n\n",
      "*Stop here*\n\n",
      "`Stop`\n\n",
    ]) {
      const text = `# Phase 1\n\nstatus: done\n\n## Conditions\n\n- ok\n\n${before}## Stop\n\nnone\n`;
      assert.equal(phaseStop(text)?.back, false, JSON.stringify(before));
    }
    // Words that only begin like it are no stop.
    assert.equal(
      phaseStop(
        "# Phase 1\n\nstatus: done\n\n## Conditions\n\n**Stopwatch**: added\n\n## Stop\n\nnone\n",
      ),
      null,
    );
  });

  it("takes no route from an HTML comment, and keeps a stop's own text and route when its evidence quotes a line Stop (review of #59, finding 3)", () => {
    assert.deepEqual(
      phaseStop(file("C2 needs a person.\n\n<!--\nRoute: plan\n-->")),
      { why: "C2 needs a person.\n\n<!--\nRoute: plan\n-->", back: false },
    );
    assert.equal(
      phaseStop(file("x <!-- Route: plan -->\n\nRoute: plan"))?.back,
      true,
    );
    const evidence =
      "The test printed:\n\n```text\nStop\n## Stop\n```\n\nPhase 2 must come first.\n\nRoute: plan";
    assert.deepEqual(phaseStop(file(evidence)), { why: evidence, back: true });
  });

  it("gives the run the plan the file was made under and where its stop sends it", () => {
    assert.deepEqual(phaseFacts(Buffer.from(file("x\n\nRoute: plan"))), {
      planSha256: SHA,
      stop: true,
      back: true,
    });
    assert.deepEqual(phaseFacts(Buffer.from(file("none"))), {
      planSha256: SHA,
      stop: false,
      back: false,
    });
  });
});

describe("the result field of a phase (#74)", () => {
  /** What a file gives whose phase is not counted: never done, never back to plan. */
  function refusal(text: string): string {
    const stop = phaseStop(text);
    assert.ok(stop !== null, `counted as done:\n${text}`);
    assert.equal(stop.back, false, text);
    assert.equal(stop.malformed, true, text);
    return stop.why;
  }

  it("counts a phase as done only with a well-formed status: done", () => {
    assert.equal(phaseStop(file("none", "", "status: done")), null);
    assert.equal(phaseStop(file("none", "", "status: done \t")), null);
    assert.equal(
      phaseStop(file("none", "", "status: done").replaceAll("\n", "\r\n")),
      null,
    );
    // Every other form is refused, not read.
    for (const field of [
      "Status: done",
      "status:done",
      " status: done",
      "**status:** done",
      "- status: done",
      "> status: done",
      "`status: done`",
      "## status: done",
      "<!--\nstatus: done\n-->",
      "```\nstatus: done\n```",
      "﻿status: done",
    ]) {
      assert.match(
        refusal(file("none", "", field)),
        /^the file has no result field: |^the file has the line "/,
        JSON.stringify(field),
      );
    }
  });

  it("does not count a phase whose file has no result field, also with ## Stop none", () => {
    assert.match(
      refusal(file("none", "", "")),
      /^the file has no result field: one line "status: done" or "status: stop" between its title and its first "## " heading$/,
    );
    // Only the lines above the first ## heading hold it: not the agent's own block, which winch
    // replaces, nor a section, nor the output a phase quotes.
    for (const extra of [
      "\nstatus: done\n",
      "\n```text\nstatus: done\n```\n",
    ]) {
      assert.match(refusal(file("none", extra, "")), /has no result field/);
    }
    assert.match(
      refusal("---\nstatus: done\n---\n# Phase 1\n\n## Stop\n\nnone\n"),
      /has no result field/,
    );
    assert.match(
      refusal("# Phase 1\n\n## Stop\n\nstatus: done\n"),
      /has no result field[\s\S]*Its "## Stop" says:\nstatus: done$/,
    );
  });

  it("does not count another value, a second field, or a line beside the field", () => {
    for (const value of ["Done", "complete", "done.", "done | stop", ""]) {
      assert.equal(
        refusal(file("none", "", `status: ${value}`)),
        `the file's result field says ${JSON.stringify(value)}, which is neither done nor stop`,
      );
    }
    assert.equal(
      refusal(file("none", "", "status: done\nstatus: stop")),
      'the file has 2 "status:" lines',
    );
    assert.equal(
      refusal(file("none", "", "status: done\n\nexcept C2")),
      'the file has the line "except C2" above its first "## " heading, where only the title and the result field may stand',
    );
    // Only a level-2 heading ends the place of the field, and one title may stand there.
    for (const [below, stray] of [
      ["### Not finished\n\nC2 does not hold.", "### Not finished"],
      ["###### Not finished", "###### Not finished"],
      ["# Blocked on C2", "# Blocked on C2"],
    ] as const) {
      assert.equal(
        refusal(file("none", "", `status: done\n\n${below}`)),
        `the file has the line ${JSON.stringify(stray)} above its first "## " heading, where only the title and the result field may stand`,
      );
    }
    assert.equal(
      refusal(file("none", "", "status: done\n\n### Update\n\nstatus: stop")),
      'the file has 2 "status:" lines',
    );
    assert.match(
      refusal(file("none", "", "status: done\nagain: 1")),
      /"again:" line, which goes only with "status: stop"/,
    );
  });

  it("does not count status: done beside a line that starts with Stop, an entity before it or not, or beside a ## Stop with text", () => {
    for (const line of [
      "Stop: C2 needs the key",
      "&nbsp;Stop: C2 needs the key",
      "&#8203;Stop: C2 needs the key",
      "&#x2003;**Stop** C2 needs the key",
    ]) {
      assert.match(
        refusal(file("none", `\n${line}\n`)),
        /besides its "## Stop" heading that starts with the word "Stop"/,
        line,
      );
    }
    // An entity startsWithStop() does not decode hides the one ## Stop heading: no section, so
    // the phase is not counted either.
    for (const entity of ["&ZeroWidthSpace;", "&emsp;"]) {
      assert.match(
        refusal(
          `# Phase 1\n\nstatus: done\n\n## Conditions\n\n- ok\n\n## ${entity}Stop\n\nC2 needs the key.\n`,
        ),
        /has no "## Stop" section/,
        entity,
      );
    }
    assert.equal(
      refusal(file("C2 needs the key.\n\nRoute: plan", "", "status: done")),
      'the file says "status: done", but its "## Stop" does not say none\n\nIts "## Stop" says:\nC2 needs the key.\n\nRoute: plan',
    );
  });

  it("stops for a person on a well-formed status: stop, with the reason and the phases to attempt again", () => {
    assert.deepEqual(phaseStop(file("C2 needs the key.", "", "status: stop")), {
      why: "C2 needs the key.",
      back: false,
    });
    assert.deepEqual(
      phaseStop(
        file("C2 needs the module.", "", "status: stop\n\nagain: 1, 2"),
      ),
      {
        why: 'C2 needs the module.\n\nPhases to attempt again, as its "again:" line names them: 1, 2',
        back: false,
      },
    );
    assert.equal(
      phaseStop(
        file("C2 needs it.\n\nRoute: plan", "", "status: stop\nagain: 1"),
      )?.back,
      true,
    );
  });

  it("stops for a person, never back to plan, on a status: stop that is not well-formed, and keeps its reason", () => {
    for (const again of ["phase 1", "0", "1, 0", "1 2", "none", "", "1,"]) {
      assert.equal(
        refusal(
          file(
            "C2 needs it.\n\nRoute: plan",
            "",
            `status: stop\nagain: ${again}`,
          ),
        ),
        `the file's "again:" line says ${JSON.stringify(again)}, which is no list of phase numbers like "1, 2"\n\nIts "## Stop" says:\nC2 needs it.\n\nRoute: plan`,
      );
    }
    assert.match(
      refusal(file("C2 needs it.", "", "status: stop\nagain: 1\nagain: 2")),
      /^the file has 2 "again:" lines$/m,
    );
    // With a stray line or a second ## Stop, a Route: plan does not send the run back either.
    assert.equal(
      refusal(
        file("C2 needs it.\n\nRoute: plan", "", "status: stop\n\nsee C2"),
      ),
      'the file has the line "see C2" above its first "## " heading, where only the title and the result field may stand\n\nIts "## Stop" says:\nC2 needs it.\n\nRoute: plan',
    );
    const two =
      'the file has 2 "## Stop" sections; a phase counts as done only with one, and it says none';
    assert.equal(
      refusal(
        file(
          "C2 needs it.\n\nRoute: plan\n\n## Stop\n\nC3 too.",
          "",
          "status: stop",
        ),
      ),
      `${two}\n\nIts "## Stop" says:\nC2 needs it.\n\nRoute: plan\n\nC3 too.`,
    );
    // The reason is shown, whichever of the two sections holds it.
    assert.equal(
      refusal(file("none\n\n## Stop\n\nC2 needs it.", "", "status: stop")),
      `${two}\n\nIts "## Stop" says:\nC2 needs it.`,
    );
    assert.equal(
      refusal("# Phase 1\n\nstatus: stop\n\n## Conditions\n\n- C2 fails\n"),
      'the file has no "## Stop" section; a phase counts as done only with one that says none',
    );
    for (const stop of ["none", ""]) {
      assert.equal(
        refusal(file(stop, "", "status: stop")),
        'the file says "status: stop", but its "## Stop" gives no reason',
      );
    }
  });

  it("goes on with an item an earlier winch began: a phase the record holds as done stays done without the field, and a stopped one is attempted again, also after Route: plan", () => {
    const plan = Buffer.from("# Plan\n");
    const planSha256 = createHash("sha256").update(plan).digest("hex");
    /** The run's place when phase 1 is done and `stopped` is the committed file of phase 2. */
    const at = (stopped: string) => {
      const files: Record<string, string> = {
        "phases/1.md": file("none", "", "").replace(SHA, planSha256),
        "phases/2.md": stopped.replace(SHA, planSha256),
      };
      return locate({
        record: {
          ...emptyRecord("1"),
          rounds: {
            planReview: [{ round: 1, fixAttempts: 0 }],
            codeReview: [],
          },
          admission: { planSha256, way: "review", round: 1 },
          phases: [
            { phase: 1, commit: "c1", fixAttempts: 0, humanCheck: null },
            { phase: 2, commit: null, fixAttempts: 0, humanCheck: null },
          ],
        },
        limits: {
          budgetUsd: null,
          rounds: 3,
          fixAttempts: 2,
          checkSeconds: 600,
        } as ItemView["limits"],
        committed: (name) =>
          name === "plan.md" ? plan : Buffer.from(files[name] ?? "# R\n"),
        facts: (step, phase) => {
          if (step === "plan")
            return { complete: true, questions: [], phases: 2 };
          if (step === "plan-review")
            return { verdict: "approve", round: 1, planSha256 };
          return phaseFacts(Buffer.from(files[`phases/${phase}.md`] ?? ""));
        },
      });
    };
    const phase2 = {
      at: { station: "phase", phase: 2, round: null, opens: null, back: null },
    };
    assert.deepEqual(at(file("C2 needs a person.", "", "")), phase2);
    assert.deepEqual(at(file("C2 needs it.\n\nRoute: plan", "", "")), phase2);
    // With the field, the same stop sends the run back to plan.
    assert.deepEqual(at(file("C2 needs it.\n\nRoute: plan")), {
      at: { station: "plan", phase: null, round: null, opens: null, back: 2 },
    });
  });
});

describe("red checks and whose they are (#43)", () => {
  it("leaves to the phase's change a red exit and a time limit, and to the environment exits 126 and 127, a start error and a signal", () => {
    assert.equal(checksFailure(run({ exitCode: 1 })), "code");
    assert.equal(
      checksFailure(run({ exitCode: null, timedOut: true, signal: "SIGTERM" })),
      "code",
    );
    assert.equal(checksFailure(run({ exitCode: 127 })), "environment");
    assert.equal(checksFailure(run({ exitCode: 126 })), "environment");
    assert.equal(
      checksFailure(run({ exitCode: null, startError: "spawn ENOENT" })),
      "environment",
    );
    assert.equal(
      checksFailure(run({ exitCode: null, signal: "SIGKILL" })),
      "environment",
    );
  });
});

describe("a command killed under sh -c (#158)", () => {
  it("leaves exits 137 and 143 to the environment, and every other code, also 136, 138, 142 and 144, to the change", () => {
    assert.equal(checksFailure(run({ exitCode: 137 })), "environment");
    assert.equal(checksFailure(run({ exitCode: 143 })), "environment");
    for (const exitCode of [1, 2, 136, 138, 142, 144]) {
      assert.equal(
        checksFailure(run({ exitCode })),
        "code",
        `exit ${exitCode}`,
      );
    }
  });

  it("keeps a run that ran out of the time limit with the change, also when the shell then exits 143", () => {
    assert.equal(checksFailure(run({ exitCode: 143, timedOut: true })), "code");
  });
});

describe("## Checks by winch (#43)", () => {
  it("has a row for each command of checks, those after the first red one not run", () => {
    const result = {
      runs: [
        run({ command: "true" }),
        run({
          command: "npm test",
          exitCode: 1,
          output: Buffer.from("not ok 1 - adds\n"),
        }),
      ],
      interrupted: false,
    } as unknown as ChecksResult;
    const report = checksReport(
      ["true", "npm test", "npm run lint"],
      result,
      "of setup.yaml",
      600,
    );
    assert.equal(
      report.split("\n").slice(2, 7).join("\n"),
      [
        "| Command | Result | Time |",
        "| ------- | ------ | ---- |",
        "| `true` | exit 0 | 1.2 s |",
        "| `npm test` | exit 1 | 1.2 s |",
        "| `npm run lint` | not run: an earlier command was red | – |",
      ].join("\n"),
    );
    assert.match(report, /^`true` printed nothing\.$/m);
    assert.match(
      report,
      /^The output of `npm test`:\n\n~~~text\nnot ok 1 - adds\n~~~$/m,
    );
  });

  it("says why no command ran when winch ran none, and keeps the last lines of a long output", () => {
    const none = checksReport(
      ["a", "b"],
      null,
      "of setup.yaml",
      600,
      "the phase stopped",
    );
    assert.match(
      none,
      /^winch did not run the checks of setup\.yaml: the phase stopped\.$/m,
    );
    assert.match(none, /^\| `a` \| not run: the phase stopped \| – \|$/m);
    assert.match(none, /^\| `b` \| not run: the phase stopped \| – \|$/m);

    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const report = checksReport(
      ["x|y"],
      {
        runs: [
          run({
            command: "x|y",
            exitCode: 2,
            output: Buffer.from(`~~~~\n${long}\x1b[31m red\x1b[0m\n`),
          }),
        ],
        interrupted: false,
      } as unknown as ChecksResult,
      "here",
      600,
    );
    assert.match(report, /^\| `x\\\|y` \| exit 2 \|/m);
    assert.match(report, /^The last lines of `x\|y`:$/m);
    const fenced = /~~~text\n([\s\S]*)\n~~~$/.exec(report)?.[1] ?? "";
    assert.equal(fenced.split("\n").length, REPORT_LINES);
    assert.match(fenced, /^line 29 red$/m);
  });

  it("puts the output in a fence no line of it closes, so that no line of it is read as the agent's text (review of #59, finding 2)", () => {
    const output =
      "ok 1\n   ~~~~~~~~\n## Stop\n\nnone of this is the agent's\n~~~~~ text\nFAIL\r";
    const stamped = stampChecks(
      file("C2 needs a person."),
      checksReport(
        ["npm test"],
        {
          runs: [run({ exitCode: 1, output: Buffer.from(output) })],
          interrupted: false,
        } as unknown as ChecksResult,
        "here",
        600,
      ),
    );
    // The agent's one ## Stop decides; the ## Stop of the output is inside winch's fence.
    assert.deepEqual(phaseStop(stamped), {
      why: "C2 needs a person.",
      back: false,
    });
    const agent = agentText(stamped);
    for (const line of [
      "ok 1",
      "   ~~~~~~~~",
      "none of this is the agent's",
      "FAIL",
    ]) {
      assert.ok(!agent.split("\n").includes(line), line);
    }
    assert.match(stamped, /^~{9}text\nok 1\n {3}~{8}\n## Stop\n/m);
    // A line ended by a carriage return alone is kept, not lost.
    assert.match(stamped, /^FAIL\n~{9}$/m);
  });

  it("drops a ## Checks by winch of the agent's that a reader takes for a heading (review of #59, finding 2)", () => {
    for (const heading of [
      " ## Checks by winch",
      "##\tChecks by winch",
      "   ## Checks by winch",
    ]) {
      const text = `${file("none")}\n${heading}\n\n| Command | Result |\n| --- | --- |\n| \`npm test\` | exit 0 |\n`;
      assert.doesNotMatch(
        agentText(text),
        /Checks by winch|npm test/,
        JSON.stringify(heading),
      );
    }
  });
});

describe("the phases to do again (#43)", () => {
  const PLAN = (redo: string) =>
    `# Plan\n\n## End state\n\nA greeting.\n\n## Phase 1 — One\n\nIntent: one.\n\n- [C1] it holds — check: agent-command — npm test\n\n## Phase 2 — Two\n\nIntent: two.\n\n- [C1] it holds — check: agent-command — npm test\n${redo}\n## Open questions\n\nnone\n`;
  const REQUIREMENTS =
    "# Item\n\n## Criteria\n\n- C1: it holds\n\n## Description\n\n> It holds.\n";

  it("reads the numbers a plan names under ## Phases to do again, and refuses a phase the plan does not have", () => {
    assert.deepEqual(checkCompleteness(REQUIREMENTS, PLAN("")), {
      missing: [],
      questions: [],
      human: [],
      redo: [],
    });
    assert.deepEqual(
      checkCompleteness(
        REQUIREMENTS,
        PLAN("\n## Phases to do again\n\nnone\n"),
      ),
      { missing: [], questions: [], human: [], redo: [] },
    );
    assert.deepEqual(
      checkCompleteness(
        REQUIREMENTS,
        PLAN(
          "\n## Phases to do again\n\n- Phase 2: it changed\n- phase 1: so did this\n",
        ),
      ),
      { missing: [], questions: [], human: [], redo: [2, 1] },
    );
    const beyond = checkCompleteness(
      REQUIREMENTS,
      PLAN("\n## Phases to do again\n\n- Phase 3: no such phase\n"),
    );
    assert.deepEqual(beyond.redo, []);
    assert.ok(
      beyond.missing.some((line) => /Phases to do again/.test(line)),
      beyond.missing.join("\n"),
    );
  });

  it("refuses a line that is no item and a heading of another level, which winch would pass over (review of #59, finding 4)", () => {
    const loose = checkCompleteness(
      REQUIREMENTS,
      PLAN(
        "\n## Phases to do again\n\nPhase 1: its helper is renamed\n- Phase 2: changed\n",
      ),
    );
    assert.deepEqual(loose.missing, [
      '"## Phases to do again" has the line "Phase 1: its helper is renamed"; write only "- Phase <n>: <why it no longer fits>" lines.',
    ]);
    for (const marks of ["#", "###"]) {
      const level = checkCompleteness(
        REQUIREMENTS,
        PLAN(`\n${marks} Phases to do again\n\n- Phase 1: changed\n`),
      );
      assert.ok(
        level.missing.includes(
          `plan.md has "${marks} Phases to do again"; the phases to do again go under "## Phases to do again", a heading of level 2.`,
        ),
        level.missing.join("\n"),
      );
      assert.deepEqual(level.redo, []);
    }
  });

  it("refuses an indented line, an indented item and a nested item, which winch would pass over (review of #59, round 2, finding 2)", () => {
    for (const [lines, line] of [
      [
        "  Phase 1: its helper is renamed\n\n- Phase 2: changed\n",
        "  Phase 1: its helper is renamed",
      ],
      ["  - Phase 1: renamed\n- Phase 2: changed\n", "  - Phase 1: renamed"],
      ["- Phase 2: changed\n  - Phase 1: renamed\n", "  - Phase 1: renamed"],
    ] as const) {
      const result = checkCompleteness(
        REQUIREMENTS,
        PLAN(`\n## Phases to do again\n\n${lines}`),
      );
      assert.deepEqual(
        result.missing,
        [
          `"## Phases to do again" has the line "${line}"; write only "- Phase <n>: <why it no longer fits>" lines.`,
        ],
        lines,
      );
    }
  });

  it("refuses any other line that holds the words Phases to do again, a heading winch does not read or a sentence (review of #59, round 3, finding 2)", () => {
    const inEndState = (text: string) =>
      PLAN("").replace("A greeting.\n", `A greeting.\n${text}`);
    for (const [plan, line] of [
      [
        PLAN("\n## **Phases to do again**\n\n- Phase 1: renamed\n"),
        "## **Phases to do again**",
      ],
      [
        inEndState("\n<h2>Phases to do again</h2>\n\n- Phase 1: renamed\n"),
        "<h2>Phases to do again</h2>",
      ],
      [
        inEndState("\nPhases to do again\n---\n\n- Phase 1: renamed\n"),
        "Phases to do again",
      ],
      [
        inEndState("\nThe plan has no phases to do again.\n"),
        "The plan has no phases to do again.",
      ],
    ] as const) {
      assert.deepEqual(
        checkCompleteness(REQUIREMENTS, plan),
        {
          missing: [
            `plan.md has the line "${line}"; the words "Phases to do again" may stand only in the one heading "## Phases to do again", which winch reads.`,
          ],
          questions: [],
          human: [],
          redo: [],
        },
        plan,
      );
    }
  });

  it("names a condition a person checks by the phase's number, also when the plan writes it with a leading zero (review of #59, finding 9)", () => {
    const plan = PLAN("").replace(
      "## Phase 1 — One\n\nIntent: one.\n",
      "## Phase 01 — One\n\nIntent: one.\n\n- it reads well — check: human — a person reads it\n",
    );
    assert.deepEqual(checkCompleteness(REQUIREMENTS, plan).human, [
      "phase 1: it reads well",
    ]);
  });

  it("keeps as done only the finished phases before the earliest one to do again", () => {
    const phases: PhaseRecord[] = [
      { phase: 1, commit: "c1", fixAttempts: 0, humanCheck: null },
      { phase: 2, commit: "c2", fixAttempts: 1, humanCheck: null },
      { phase: 3, commit: null, fixAttempts: 2, humanCheck: null },
    ];
    const plan = (redo: string) =>
      `# Plan\n\n## End state\n\nx\n\n## Phase 1 — A\n\n- [C1] a — check: agent-command — t\n\n## Phase 2 — B\n\n- [C1] b — check: agent-command — t\n\n## Phase 3 — C\n\n- [C1] c — check: agent-command — t\n${redo}\n## Open questions\n\nnone\n`;
    assert.deepEqual(
      keptPhases(phases, Buffer.from(REQUIREMENTS), Buffer.from(plan(""))).map(
        (p) => p.phase,
      ),
      [1, 2],
    );
    assert.deepEqual(
      keptPhases(
        phases,
        Buffer.from(REQUIREMENTS),
        Buffer.from(plan("\n## Phases to do again\n\n- Phase 2: changed\n")),
      ).map((p) => p.phase),
      [1],
    );
    assert.deepEqual(
      keptPhases(
        phases,
        Buffer.from(REQUIREMENTS),
        Buffer.from(
          plan(
            "\n## Phases to do again\n\n- Phase 3: changed\n- Phase 1: changed\n",
          ),
        ),
      ),
      [],
    );
  });
});
