// The description against the committed requirements.md (#163, #179): shared by the stop before a
// station (src/run.ts) and the condition of the merge (src/merge.ts), so that both decide alike.

import {
  ANSWERS_FILE,
  type Answer,
  answersQuestion,
  DESCRIPTION_FILE,
  readAnswers,
} from "./answers.ts";
import {
  type DescriptionChange,
  descriptionChange,
} from "./description-change.ts";
import { fileAt } from "./git.ts";
import type { ItemSession } from "./step.ts";

/** Before every comment: GitHub's `since` has no value for "all". */
export const ALL_COMMENTS = "2000-01-01T00:00:00Z";

/** The answers on the item branch. Throws, saying what to do, for a file winch did not write. */
export function committedAnswers(session: ItemSession): Answer[] {
  const path = `${session.itemDir}/${ANSWERS_FILE}`;
  const entry = fileAt(session.repoDir, session.tip, path, session.env);
  if (entry.kind === "absent") return [];
  const answers = entry.kind === "file" ? readAnswers(entry.content) : null;
  if (answers !== null) return answers;
  throw new Error(
    `${path} on ${session.branch.branch} is not as winch writes it, so winch cannot tell which answers it took, and nothing was started. Put the version of winch's last commit of it back (git log -- ${path} lists the commits), commit and push it, and start the run again`,
  );
}

/** How the description differs from the committed requirements.md, or null (#163). */
export function changedDescription(
  session: ItemSession,
): DescriptionChange | null {
  const entry = fileAt(
    session.repoDir,
    session.tip,
    `${session.itemDir}/requirements.md`,
    session.env,
  );
  return entry.kind !== "file"
    ? null
    : descriptionChange(
        entry.content.toString("utf8"),
        session.item.descriptionRevision,
        session.item.description,
      );
}

/**
 * When the description was last edited, by the tracker's clock, as the time from which an answer
 * to the change counts: before every comment where the tracker gives none.
 */
export async function editedSince(session: ItemSession): Promise<string> {
  try {
    return (
      (await session.tracker.descriptionEditedAt(session.item.ref)) ??
      ALL_COMMENTS
    );
  } catch (error) {
    throw new Error(
      `the time of the last edit of the description of item ${session.item.ref} could not be read, so nothing was started: ${(error as Error).message}`,
    );
  }
}

/** Whether a taken `keep` names the description as it reads now, written since its last edit. */
export async function descriptionKept(session: ItemSession): Promise<boolean> {
  const answers = committedAnswers(session);
  if (!answers.some((answer) => answer.file === DESCRIPTION_FILE)) return false;
  const since = await editedSince(session);
  return answersQuestion(
    answers,
    DESCRIPTION_FILE,
    Buffer.from(session.item.description),
    () => since,
  );
}
