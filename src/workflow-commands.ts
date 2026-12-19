// The runner of GitHub Actions reads a line of a step's output whose first characters, after
// white space, are `::` as a workflow command (#76). winch prints text from outside on stderr (an
// item, a comment, an agent's words, an error of git or GitHub), so no such line may reach it.

/** The line breaks at which the runner splits a step's output. */
const BREAKS = new Set(["\n", "\r"]);

/**
 * Wraps a writer so that no line it writes starts with `::` after white space: a space goes
 * between the two colons. The writes need not end at a line break; the state of the line carries
 * from one write to the next, so `::` split over two writes is caught too.
 */
export function withoutCommands(
  write: (text: string) => void,
): (text: string) => void {
  // "blank": the line so far is white space; "colon": that, then one colon; "text": anything else.
  let line: "blank" | "colon" | "text" = "blank";
  return (text) => {
    let out = "";
    for (const char of text) {
      if (BREAKS.has(char)) {
        line = "blank";
      } else if (line === "blank") {
        if (char === ":") line = "colon";
        else if (!/\s/u.test(char)) line = "text";
      } else if (line === "colon") {
        if (char === ":") out += " ";
        line = "text";
      }
      out += char;
    }
    write(out);
  };
}
