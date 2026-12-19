// The only view of a tracker the core of winch has. Everything tracker-specific lives in
// an adapter; the mapping type below is the one place where the tracker's own vocabulary
// appears, because the setup file has to name what a signal becomes.

import type { CommentContent } from "../content/model.ts";

/** An item reference as the tracker writes it, such as `42` or `PROJ-1`. Never parsed by the core. */
export type ItemRef = string;

export const SIGNALS = ["ready", "run", "needs-human"] as const;
export type SignalName = (typeof SIGNALS)[number];

/** What a signal becomes in the tracker, as the setup file maps it. */
export type SignalMapping = { label: string } | { status: string };

export type SignalMap = Record<SignalName, SignalMapping>;

export interface Item {
  ref: ItemRef;
  title: string;
  description: string;
  /**
   * Opaque. It differs from an earlier value exactly when the description changed, so a
   * caller that stored it can tell that the requirements moved.
   */
  descriptionRevision: string;
  closed: boolean;
  /**
   * The signals set on the item now, in the order of SIGNALS. Always empty for a closed
   * item, whatever the tracker still keeps on it.
   */
  signals: SignalName[];
}

export interface SignalOrigin {
  /**
   * Who set the signal, as the tracker names that actor and as a setup lists it. Null when the
   * tracker cannot name anyone, which is a valid answer: the caller must then refuse to start.
   * The core compares it with the setup's names, ASCII letters without case and everything else
   * exactly, so an adapter reports it unchanged.
   */
  actor: string | null;
  /** ISO 8601 time. */
  at: string;
}

/**
 * Whether two names the tracker gives name the same actor. ASCII letters compare without case,
 * because GitHub logins do and a setup is written by hand; every other character compares
 * exactly, because full case folding would make distinct names equal (the Kelvin sign, U+212A,
 * lowercases to "k"). Nothing is trimmed and no suffix is dropped: an app's `name[bot]` and a
 * person's `name` are two actors.
 */
export function sameActor(a: string, b: string): boolean {
  return asciiLower(a) === asciiLower(b);
}

function asciiLower(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** Whether `actor` is one of `names`, compared by `sameActor`; an actor nobody can name is not. */
export function isListed(
  actor: string | null,
  names: readonly string[],
): boolean {
  return actor !== null && names.some((name) => sameActor(name, actor));
}

/** A comment on an item, as `commentsSince` reads it. */
export interface ItemComment {
  /** The identifier `writeStateComment` and `postEvent` return for a comment they wrote. */
  id: string;
  /** Who wrote it, as `SignalOrigin.actor`: as the tracker names the actor, null for nobody. */
  actor: string | null;
  /** When it was written, ISO 8601. A later edit of the comment does not move it. */
  at: string;
  /** The body as text: as written where the tracker stores text, its text where it stores a document. */
  text: string;
  /** Whether `actor` is on the list the caller passed, as `isListed` decides it. */
  listed: boolean;
}

/**
 * Comment content is structured, and every string in it is plain text, never Markdown or
 * any other markup: each adapter renders it in the tracker's own body format, puts every
 * character of every string into the body, and lets no string mention anyone. White space at
 * the ends of a string and in runs is shown as the body format shows it. After rendering, the
 * host may still turn references such as `#3`, commit ids, emoji shortcodes and the
 * repository's autolinks into links or glyphs.
 */
export type { CommentContent };

export type StateContent = CommentContent;

export const EVENT_KINDS = [
  /** The plan is ready, or it changed. */
  "plan",
  /** A question, missing information, or a refused start. */
  "question",
  /** A human answer was accepted. */
  "answer",
  "pull-request-opened",
  "run-stopped",
  /** A required check did not pass on the commit a merged pull request put on the default branch. */
  "default-branch-red",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export interface EventContent extends CommentContent {
  kind: EventKind;
}

const EVENT_HEADINGS: Record<EventKind, string> = {
  plan: "Plan",
  question: "Question",
  answer: "Answer accepted",
  "pull-request-opened": "Pull request opened",
  "run-stopped": "Run stopped",
  "default-branch-red": "Default branch red",
};

/** An event as the content its comment shows: the kind leads the title. */
export function eventComment(event: EventContent): CommentContent {
  return {
    title: `${EVENT_HEADINGS[event.kind]}: ${event.title}`,
    fields: event.fields,
    sections: event.sections,
  };
}

/**
 * Whether a comment's text, as `commentsSince` gives it, starts with the heading of an event of
 * this kind, whatever the event's own title: in a body format that keeps its markup, the heading
 * has its marks and its colon may be escaped.
 */
export function isEventText(text: string, kind: EventKind): boolean {
  const heading = text.replace(/^#+ /, "");
  return [":", "\\:"].some((colon) =>
    heading.startsWith(`${EVENT_HEADINGS[kind]}${colon} `),
  );
}

export interface PullRequestLink {
  url: string;
}

export type CloseResult = "closed" | "already-closed";

/** An item to open. */
export interface ItemToOpen {
  /** Plain text. */
  title: string;
  /** Sent as given, in the form `read` returns a description. */
  description: string;
  /**
   * Marks the item as a bug, in the way the tracker tells one from other items. A tracker may
   * drop the mark without an error, so a caller that needs it known says it in the title too.
   */
  bug: boolean;
}

/** How `openItem` finds an item that an earlier call, which may have died, opened already. */
export interface OpenedOnce {
  /** A text the description holds and no other item's does, such as an attempt's identifier. */
  key: string;
  /** ISO 8601; an item opened before the second of it is not looked at. */
  since: string;
  /**
   * The account that opened it, as `SignalOrigin.actor`. An item by anyone else, or by nobody the
   * tracker names, does not count, whatever its description holds: the key may be public.
   */
  by: string;
}

export interface Tracker {
  /** Fails with TrackerError "not-found" when the reference names no item. */
  read(ref: ItemRef): Promise<Item>;

  /**
   * Null when the signal is not set on the item now, decided as `read` decides it, whatever
   * the tracker's history says; always null for a closed item. Also null when the item carries
   * the signal but the tracker holds no record of who set it.
   */
  signalOrigin(ref: ItemRef, signal: SignalName): Promise<SignalOrigin | null>;

  /**
   * When the signal now on the item was set last: the `at` of `signalOrigin`, so null exactly
   * when that is null, for a caller that needs the time and not who set it.
   */
  signalSetAt(ref: ItemRef, signal: SignalName): Promise<string | null>;

  /**
   * The comments on the item written in the second of `since` (ISO 8601) or later, oldest first,
   * the adapter's own state and event comments among them. The resolution is the second, as
   * trackers give times: a comment of the same second is kept, also when `since` has a fraction. A comment whose actor is not on
   * `listed` is returned with `listed` false, never left out: the caller decides what it is
   * worth. Fails with TrackerError "invalid" when `since` is not a time.
   */
  commentsSince(
    ref: ItemRef,
    since: string,
    listed: readonly string[],
  ): Promise<ItemComment[]>;

  /**
   * When the description was last edited, ISO 8601; null when it was never edited after the
   * item was created. A signal or a comment is no edit of the description.
   */
  descriptionEditedAt(ref: ItemRef): Promise<string | null>;

  /**
   * Setting a signal that is set, or clearing one that is not, changes nothing. Where the
   * tracker carries signals as statuses, setting one signal replaces another.
   */
  setSignal(ref: ItemRef, signal: SignalName): Promise<void>;
  clearSignal(ref: ItemRef, signal: SignalName): Promise<void>;

  /**
   * Creates the state comment when `commentId` is null, otherwise overwrites the comment
   * with that identifier. Returns the identifier, which the caller stores: the adapter never
   * finds the comment by reading comment bodies, and the body is the rendered content and
   * nothing more, so it carries no hidden marker. Fails with TrackerError "not-found", and
   * writes nothing, when the identifier names no comment on this item.
   */
  writeStateComment(
    ref: ItemRef,
    content: StateContent,
    commentId: string | null,
  ): Promise<string>;

  /**
   * Posts a separate comment for one event and returns its identifier. The text `commentsSince`
   * gives for it has to pass `isEventText` for the event's kind, by which the core knows its own
   * event again.
   */
  postEvent(ref: ItemRef, event: EventContent): Promise<string>;

  /**
   * Linking the same pull request again changes nothing. Fails with TrackerError "invalid"
   * when the link could not close the item on merge. An adapter that puts the link into the pull
   * request's body hands the whole new body to `checkBody` right before it sends it; when that
   * throws, nothing is sent and the link fails with its error.
   */
  linkPullRequest(
    ref: ItemRef,
    pullRequest: PullRequestLink,
    checkBody?: (body: string) => void,
  ): Promise<void>;

  /** Closes the item unless the merge already closed it. */
  closeIfOpen(ref: ItemRef): Promise<CloseResult>;

  /**
   * Opens an item, without any signal, and returns its reference. With `once`, an item that
   * `once.by` opened in the second of `once.since` or later, open or closed now, and whose
   * description holds `once.key`, is returned instead (the first such one) and nothing is opened.
   * Fails with TrackerError "invalid", and sends nothing, when the key is empty or not in the
   * description, or `once.since` is not a time. After TrackerError "failed" the item may have
   * been opened: only a call with `once` can be made again without opening a second one.
   */
  openItem(item: ItemToOpen, once?: OpenedOnce): Promise<ItemRef>;
}

export type TrackerErrorKind = "not-found" | "invalid" | "failed";

export class TrackerError extends Error {
  readonly kind: TrackerErrorKind;

  constructor(kind: TrackerErrorKind, message: string) {
    super(message);
    this.name = "TrackerError";
    this.kind = kind;
  }
}
