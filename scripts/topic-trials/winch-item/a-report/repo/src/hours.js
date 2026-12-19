import { readFileSync } from "node:fs";

const FILE = new URL("../data/hours.json", import.meta.url);

/** Every entry: its day as `2026-11-02`, the person and the minutes. No two people share a name. */
export function allHours() {
  return JSON.parse(readFileSync(FILE, "utf8"));
}
