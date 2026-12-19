import { readFileSync } from "node:fs";

const FILE = new URL("../data/bookings.json", import.meta.url);

/** Every booking: its day as `2026-11-03`, its text and its amount in cents. */
export function allBookings() {
  return JSON.parse(readFileSync(FILE, "utf8"));
}
