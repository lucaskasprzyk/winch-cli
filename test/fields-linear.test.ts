import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { PATTERNS } from "../src/fields.ts";

// The regular expressions of src/fields.ts: where they are written (#169), and, in the cases
// that follow, how long they take.

const SOURCE = readFileSync(
  new URL("../src/fields.ts", import.meta.url),
  "utf8",
);

/** The source without the declaration of `PATTERNS` and without comments. */
function sourceOutsideList(): string {
  const start = SOURCE.indexOf("export const PATTERNS = [");
  const end = SOURCE.indexOf("\n] as const satisfies", start);
  assert.ok(start !== -1 && end !== -1, "the declaration of PATTERNS is found");
  const outside = SOURCE.slice(0, start) + SOURCE.slice(end);
  return outside.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("the regular expressions of src/fields.ts (#169)", () => {
  it("has one entry per pattern, each with a name and a worst input of the length asked", () => {
    const names = new Set<string>();
    for (const entry of PATTERNS) {
      assert.ok(!names.has(entry.name), `${entry.name} is listed twice`);
      names.add(entry.name);
      assert.ok(entry.pattern instanceof RegExp, entry.name);
      assert.equal(entry.worst(1000).length, 1000, entry.name);
    }
    assert.ok(names.size > 0);
  });

  it("writes no regular expression outside the list: no `new RegExp`, no literal at a call or in a const", () => {
    const outside = sourceOutsideList();
    const forbidden = [
      "new RegExp",
      ".exec(/",
      ".test(/",
      ".match(/",
      ".matchAll(/",
      ".replace(/",
      ".split(/",
      ".search(/",
      "= /",
    ];
    for (const needle of forbidden) {
      assert.ok(
        !outside.includes(needle),
        `src/fields.ts holds \`${needle}\` outside PATTERNS`,
      );
    }
  });

  it("sees a literal outside the list when one is put there", () => {
    // The reading above would find nothing if it cut out too much: plant one and look again.
    const planted = SOURCE.replace(
      "export function linesOf",
      "const PLANTED = /a/;\nexport function linesOf",
    );
    const start = planted.indexOf("export const PATTERNS = [");
    const end = planted.indexOf("\n] as const satisfies", start);
    const outside = planted.slice(0, start) + planted.slice(end);
    assert.ok(outside.includes("= /"));
  });
});

/** One use of `pattern` on `text`: every match for `g`, one try otherwise (a clone shares no state). */
// The `/a*b/` case below plants a quadratic pattern; it has no flag, so it is tried once.
function useOnce(pattern: RegExp, text: string): void {
  const clone = new RegExp(pattern.source, pattern.flags);
  if (clone.global) {
    // `replace` walks every match without making a result array for each one.
    text.replace(clone, "");
  } else {
    clone.exec(text);
  }
}

/** Milliseconds per call of `call`: the least of five runs, each repeating it for at least 5 ms. */
function perCall(call: () => void): number {
  let least = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 5; run++) {
    let calls = 0;
    const start = performance.now();
    let elapsed = 0;
    do {
      call();
      calls++;
      elapsed = performance.now() - start;
    } while (elapsed < 5);
    least = Math.min(least, elapsed / calls);
  }
  return least;
}

/** One measurement: how much longer a call takes at 40 000 characters than at 10 000. */
function measureGrowth(
  pattern: RegExp,
  worst: (length: number) => string,
): number {
  const small = worst(10_000);
  const large = worst(40_000);
  useOnce(pattern, small);
  useOnce(pattern, large);
  const atLarge = perCall(() => useOnce(pattern, large));
  const atSmall = perCall(() => useOnce(pattern, small));
  return atLarge / atSmall;
}

/**
 * How much longer a call takes at 40 000 characters than at 10 000 (4 when linear, 16 when quadratic).
 * A busy machine gives single slow ratios, so a ratio of 8 or more is measured again, three
 * measurements at most, and the least ratio measured is returned: it reaches 8 only when all three do.
 */
function growth(
  pattern: RegExp,
  worst: (length: number) => string,
  measure: () => number = () => measureGrowth(pattern, worst),
): number {
  let least = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3; attempt++) {
    least = Math.min(least, measure());
    if (least < 8) break;
  }
  return least;
}

/** A stand-in measurement that gives `ratios` in turn and counts its calls. */
function standIn(ratios: number[]): {
  measure: () => number;
  calls: () => number;
} {
  let calls = 0;
  return {
    measure: () =>
      ratios[calls++] ?? assert.fail("measured more than three times"),
    calls: () => calls,
  };
}

describe("the regular expressions of src/fields.ts take linear time (#169)", () => {
  for (const entry of PATTERNS) {
    it(`${entry.name}: 4 times the text takes under 8 times as long`, () => {
      const ratio = growth(entry.pattern, entry.worst);
      assert.ok(ratio < 8, `${entry.name}: ratio ${ratio.toFixed(1)}`);
    });
  }

  it("sees a quadratic pattern: /a*b/ on a run of a's fails the same check", () => {
    const ratio = growth(/a*b/, (n) => "a".repeat(n));
    assert.ok(ratio >= 8, `ratio ${ratio.toFixed(1)} is not quadratic`);
  });

  it("fails an entry only after three ratios of 8 or more in a row (stand-in measurement)", () => {
    const never = /a/;
    const worst = (n: number) => "a".repeat(n);

    const slowTwice = standIn([9, 9, 3]);
    const passes = growth(never, worst, slowTwice.measure);
    assert.equal(passes, 3);
    assert.equal(slowTwice.calls(), 3);

    const slowThrice = standIn([9, 9, 9]);
    const fails = growth(never, worst, slowThrice.measure);
    assert.equal(slowThrice.calls(), 3);
    assert.throws(
      () => assert.ok(fails < 8, `entry: ratio ${fails.toFixed(1)}`),
      /ratio 9\.0/,
    );

    const leastNotLast = standIn([12, 9, 10]);
    const least = growth(never, worst, leastNotLast.measure);
    assert.equal(leastNotLast.calls(), 3);
    assert.throws(
      () => assert.ok(least < 8, `entry: ratio ${least.toFixed(1)}`),
      /ratio 9\.0/,
    );

    const fast = standIn([3]);
    assert.equal(growth(never, worst, fast.measure), 3);
    assert.equal(fast.calls(), 1);
  });
});
