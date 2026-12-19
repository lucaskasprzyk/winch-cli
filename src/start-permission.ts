// Who may make an agent start on CI. Nobody watches a run there, so the start has to come from
// a person the setup on the default branch lists: the one who set the item's `run` signal.

import { type LoadedSetup, SETUP_PATH } from "./setup.ts";
import {
  type EventContent,
  type Item,
  type SignalOrigin,
  sameActor,
  type Tracker,
} from "./tracker/contract.ts";

// The comparison lives with the contract, which marks comments by it too; tests import it here.
export { sameActor };

/** Why a start on CI was refused, and the origin of the signal when the tracker gave one. */
export interface Refusal {
  reason: string;
  origin: SignalOrigin | null;
  /** True when the setup's list is what refused: listing the actor would let the start through. */
  listed: boolean;
}

/**
 * Null when the item that was read carries the `run` signal and the actor who set it is listed
 * in `tracker.allowed` of the loaded setup; otherwise why the start is refused. Whether the
 * signal is set comes from the item, which the contract defines as what is set now, and never
 * from the origin, which an adapter reads from a history that can disagree. A failure to read
 * the origin is a refusal, never a permission.
 */
export async function startRefusal(
  tracker: Tracker,
  item: Item,
  loaded: LoadedSetup,
): Promise<Refusal | null> {
  const where = `tracker.allowed in ${SETUP_PATH} on ${loaded.ref}`;
  const unset = (reason: string): Refusal => ({
    reason,
    origin: null,
    listed: false,
  });
  if (item.closed) {
    return unset(
      `item ${item.ref} is closed, so its run signal starts nothing`,
    );
  }
  if (!item.signals.includes("run")) {
    return unset(
      `the run signal is not set on item ${item.ref} now: it was never set, or it was removed again`,
    );
  }
  let origin: SignalOrigin | null;
  try {
    origin = await tracker.signalOrigin(item.ref, "run");
  } catch (error) {
    return unset(
      `winch could not read who set the run signal on item ${item.ref}: ${(error as Error).message}`,
    );
  }
  if (origin === null) {
    return unset(
      `item ${item.ref} carries the run signal, but the tracker names no setting of it: its history holds none, or the signal was removed meanwhile`,
    );
  }
  const { actor } = origin;
  if (actor === null) {
    return {
      reason: `the tracker names nobody as the one who set the run signal on item ${item.ref} (an account that no longer exists, for example)`,
      origin,
      listed: false,
    };
  }
  const allowed = loaded.setup.tracker.allowed;
  if (allowed.some((name) => sameActor(name, actor))) return null;
  return {
    reason:
      allowed.length === 0
        ? `${actor} set the run signal, and ${where} is empty, so nobody may start a run on CI`
        : `${actor} set the run signal, and ${where} does not list ${actor}`,
    origin,
    listed: true,
  };
}

/** The event comment that tells the item why its run did not start. */
export function refusalEvent(
  step: string,
  refusal: Refusal,
  loaded: LoadedSetup,
): EventContent {
  const { origin } = refusal;
  const fields = [{ name: "Reason", value: refusal.reason }];
  if (origin !== null) {
    fields.push(
      {
        name: "Signal set by",
        value: origin.actor ?? "nobody the tracker names",
      },
      { name: "Signal set at", value: origin.at },
    );
  }
  fields.push({
    name: "Setup",
    value: `${SETUP_PATH} on ${loaded.ref} at ${loaded.commit}`,
  });
  const lines = [
    `A person listed in tracker.allowed of ${SETUP_PATH} on the default branch removes the run signal from the open item and sets it again, or sets it when it is not set: the one who set it last is the one who counts.`,
  ];
  if (refusal.listed && origin?.actor) {
    lines.push(
      `To let ${origin.actor} start runs on CI, add that name to tracker.allowed there.`,
    );
  }
  return {
    kind: "question",
    title: `${step} was not started on CI`,
    fields,
    sections: [{ heading: "To start it", lines }],
  };
}
