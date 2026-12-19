import { renderMarkdown } from "../../src/content/markdown.ts";
import {
  type CommentContent,
  checkTable,
  type Section,
} from "../../src/content/model.ts";
import {
  type CloseResult,
  type EventContent,
  eventComment,
  type Item,
  type ItemComment,
  type ItemRef,
  type ItemToOpen,
  isListed,
  type OpenedOnce,
  type PullRequestLink,
  SIGNALS,
  type SignalMap,
  type SignalName,
  type SignalOrigin,
  type StateContent,
  sameActor,
  type Tracker,
  TrackerError,
} from "../../src/tracker/contract.ts";

/** A rich-text tree in the shape of Atlassian's document format, as Jira stores comment bodies. */
export interface DocumentNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string }>;
  content?: DocumentNode[];
}

export type CommentBody = string | DocumentNode;

export interface MemoryTrackerOptions {
  signals: SignalMap;
  /** `PROJ` gives references `PROJ-1`, `PROJ-2`; null gives `1`, `2`. */
  refPrefix: string | null;
  bodyFormat: "markdown" | "document";
  /** Who the tracker records for changes made through the adapter; null when it names nobody. */
  actor: string | null;
  /** The status of an item no signal holds. */
  openStatus: string;
  closedStatus: string;
  now?: () => string;
}

interface StoredComment {
  id: string;
  body: CommentBody;
  actor: string | null;
  at: string;
}

/** One change of the description in the item's changelog, as Jira keeps one per field. */
interface DescriptionChange {
  at: string;
  from: string;
  to: string;
}

interface StoredItem {
  ref: ItemRef;
  title: string;
  description: string;
  revision: number;
  status: string;
  labels: Set<string>;
  closed: boolean;
  origins: Map<SignalName, SignalOrigin>;
  comments: StoredComment[];
  descriptionLog: DescriptionChange[];
  links: PullRequestLink[];
  bug: boolean;
  actor: string | null;
  at: string;
}

export interface NewItem {
  title: string;
  description: string;
  closed?: boolean;
  bug?: boolean;
  /** Who opened it and when; left out, as the adapter's own. */
  actor?: string | null;
  at?: string;
}

export class MemoryTracker implements Tracker {
  readonly options: MemoryTrackerOptions;
  readonly #items = new Map<ItemRef, StoredItem>();
  #lastItem = 0;
  #lastComment = 0;
  #tick = 0;

  constructor(options: MemoryTrackerOptions) {
    this.options = options;
  }

  addItem(item: NewItem): ItemRef {
    this.#lastItem += 1;
    const prefix = this.options.refPrefix;
    const ref =
      prefix === null ? String(this.#lastItem) : `${prefix}-${this.#lastItem}`;
    const closed = item.closed ?? false;
    this.#items.set(ref, {
      ref,
      title: item.title,
      description: item.description,
      revision: 1,
      status: closed ? this.options.closedStatus : this.options.openStatus,
      labels: new Set(),
      closed,
      origins: new Map(),
      comments: [],
      descriptionLog: [],
      links: [],
      bug: item.bug ?? false,
      actor: item.actor === undefined ? this.options.actor : item.actor,
      at: item.at ?? this.options.now?.() ?? this.#atTick(),
    });
    return ref;
  }

  /** A person opens a closed item again; the labels it kept count again. */
  reopen(ref: ItemRef): void {
    const item = this.#get(ref);
    item.closed = false;
    item.status = this.options.openStatus;
  }

  /** Every item's reference, in the order they were opened. */
  refs(): ItemRef[] {
    return [...this.#items.keys()];
  }

  isBug(ref: ItemRef): boolean {
    return this.#get(ref).bug;
  }

  editTitle(ref: ItemRef, title: string): void {
    this.#get(ref).title = title;
  }

  deleteComment(ref: ItemRef, id: string): void {
    const item = this.#get(ref);
    item.comments = item.comments.filter((comment) => comment.id !== id);
  }

  editDescription(ref: ItemRef, description: string, at?: string): void {
    const item = this.#get(ref);
    if (item.description === description) return;
    item.descriptionLog.push({
      at: at ?? this.#now(),
      from: item.description,
      to: description,
    });
    item.description = description;
    item.revision += 1;
  }

  setSignalBy(
    ref: ItemRef,
    signal: SignalName,
    actor: string | null,
    at: string,
  ): void {
    this.#apply(this.#get(ref), signal, { actor, at });
  }

  /** Takes the signal off the item and keeps its origin, as a history that missed the removal. */
  dropSignalOutsideHistory(ref: ItemRef, signal: SignalName): void {
    const item = this.#get(ref);
    const mapping = this.options.signals[signal];
    if ("label" in mapping) item.labels.delete(mapping.label);
    else if (item.status === mapping.status) {
      item.status = this.options.openStatus;
    }
  }

  /** A comment a person writes; without an actor and a time, as the adapter's own. */
  addComment(
    ref: ItemRef,
    body: CommentBody,
    actor?: string | null,
    at?: string,
  ): string {
    return this.#addComment(this.#get(ref), body, actor, at);
  }

  comments(ref: ItemRef): Array<{ id: string; body: CommentBody }> {
    return this.#get(ref).comments.map(({ id, body }) => ({ id, body }));
  }

  links(ref: ItemRef): PullRequestLink[] {
    return this.#get(ref).links.map((link) => ({ ...link }));
  }

  async read(ref: ItemRef): Promise<Item> {
    const item = this.#get(ref);
    return {
      ref: item.ref,
      title: item.title,
      description: item.description,
      descriptionRevision: `${item.ref}@${item.revision}`,
      closed: item.closed,
      signals: SIGNALS.filter((signal) => this.#isSet(item, signal)),
    };
  }

  async signalOrigin(
    ref: ItemRef,
    signal: SignalName,
  ): Promise<SignalOrigin | null> {
    const item = this.#get(ref);
    if (!this.#isSet(item, signal)) return null;
    const origin = item.origins.get(signal);
    return origin === undefined ? null : { ...origin };
  }

  async signalSetAt(ref: ItemRef, signal: SignalName): Promise<string | null> {
    return (await this.signalOrigin(ref, signal))?.at ?? null;
  }

  async commentsSince(
    ref: ItemRef,
    since: string,
    listed: readonly string[],
  ): Promise<ItemComment[]> {
    const from = Date.parse(since);
    if (Number.isNaN(from)) {
      throw new TrackerError("invalid", `Not a time: ${JSON.stringify(since)}`);
    }
    return this.#get(ref)
      .comments.filter(
        (comment) => Date.parse(comment.at) >= Math.floor(from / 1000) * 1000,
      )
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .map((comment) => ({
        id: comment.id,
        actor: comment.actor,
        at: comment.at,
        text: bodyText(comment.body),
        listed: isListed(comment.actor, listed),
      }));
  }

  async descriptionEditedAt(ref: ItemRef): Promise<string | null> {
    return this.#get(ref).descriptionLog.at(-1)?.at ?? null;
  }

  async setSignal(ref: ItemRef, signal: SignalName): Promise<void> {
    const item = this.#get(ref);
    if (this.#isSet(item, signal)) return;
    this.#apply(item, signal, { actor: this.options.actor, at: this.#now() });
  }

  async clearSignal(ref: ItemRef, signal: SignalName): Promise<void> {
    const item = this.#get(ref);
    const mapping = this.options.signals[signal];
    if ("label" in mapping) {
      item.labels.delete(mapping.label);
    } else if (item.status === mapping.status) {
      item.status = this.options.openStatus;
    }
  }

  async writeStateComment(
    ref: ItemRef,
    content: StateContent,
    commentId: string | null,
  ): Promise<string> {
    const item = this.#get(ref);
    const body = this.#render(content);
    if (commentId === null) return this.#addComment(item, body);
    const comment = item.comments.find(
      (candidate) => candidate.id === commentId,
    );
    if (comment === undefined) {
      throw new TrackerError("not-found", `No comment ${commentId} on ${ref}`);
    }
    comment.body = body;
    return comment.id;
  }

  async postEvent(ref: ItemRef, event: EventContent): Promise<string> {
    const item = this.#get(ref);
    return this.#addComment(item, this.#render(eventComment(event)));
  }

  async linkPullRequest(
    ref: ItemRef,
    pullRequest: PullRequestLink,
    // The links are kept beside the item, so no body is sent and none is checked.
    _checkBody?: (body: string) => void,
  ): Promise<void> {
    const item = this.#get(ref);
    if (item.links.some((link) => link.url === pullRequest.url)) return;
    item.links.push({ ...pullRequest });
  }

  async closeIfOpen(ref: ItemRef): Promise<CloseResult> {
    const item = this.#get(ref);
    if (item.closed) return "already-closed";
    item.closed = true;
    item.status = this.options.closedStatus;
    return "closed";
  }

  async openItem(item: ItemToOpen, once?: OpenedOnce): Promise<ItemRef> {
    if (once !== undefined) {
      const from = Date.parse(once.since);
      if (
        once.key === "" ||
        !item.description.includes(once.key) ||
        Number.isNaN(from)
      ) {
        throw new TrackerError("invalid", "no key or no time to find it by");
      }
      for (const opened of this.#items.values()) {
        if (
          opened.actor !== null &&
          sameActor(opened.actor, once.by) &&
          Date.parse(opened.at) >= Math.floor(from / 1000) * 1000 &&
          opened.description.includes(once.key)
        ) {
          return opened.ref;
        }
      }
    }
    return this.addItem(item);
  }

  #get(ref: ItemRef): StoredItem {
    const item = this.#items.get(ref);
    if (item === undefined)
      throw new TrackerError("not-found", `No item ${ref}`);
    return item;
  }

  // A closed item has no signals, even where the tracker keeps a label on it.
  #isSet(item: StoredItem, signal: SignalName): boolean {
    if (item.closed) return false;
    const mapping = this.options.signals[signal];
    return "label" in mapping
      ? item.labels.has(mapping.label)
      : item.status === mapping.status;
  }

  #apply(item: StoredItem, signal: SignalName, origin: SignalOrigin): void {
    const mapping = this.options.signals[signal];
    if ("label" in mapping) item.labels.add(mapping.label);
    else item.status = mapping.status;
    item.origins.set(signal, origin);
  }

  #addComment(
    item: StoredItem,
    body: CommentBody,
    actor: string | null = this.options.actor,
    at: string = this.#now(),
  ): string {
    this.#lastComment += 1;
    const id = `comment-${this.#lastComment}`;
    item.comments.push({ id, body, actor, at });
    return id;
  }

  /** The body this tracker stores for the content, in its configured format. */
  #render(content: CommentContent): CommentBody {
    return this.options.bodyFormat === "markdown"
      ? renderMarkdown(content)
      : renderDocument(content);
  }

  #now(): string {
    if (this.options.now !== undefined) return this.options.now();
    this.#tick += 1;
    return this.#atTick();
  }

  #atTick(): string {
    return new Date(Date.UTC(2026, 11, 1, 12, 0, this.#tick)).toISOString();
  }
}

/** The text of a body: a document's text nodes, a hard break as a line break, blocks on lines of their own. */
export function bodyText(body: CommentBody): string {
  if (typeof body === "string") return body;
  const blocks: string[] = [];
  const inline = (node: DocumentNode): string =>
    node.type === "text"
      ? (node.text ?? "")
      : node.type === "hardBreak"
        ? "\n"
        : (node.content ?? []).map(inline).join("");
  const walk = (node: DocumentNode): void => {
    if (node.type === "paragraph" || node.type === "heading") {
      blocks.push(inline(node));
    } else {
      for (const child of node.content ?? []) walk(child);
    }
  };
  walk(body);
  return blocks.join("\n");
}

/** A person's text as this format stores it: one paragraph, a line break a hard break. */
export function textBody(
  format: MemoryTrackerOptions["bodyFormat"],
  value: string,
): CommentBody {
  if (format === "markdown") return value;
  return {
    type: "doc",
    attrs: { version: 1 },
    content: [paragraph(text(value))],
  };
}

/** The content as a document tree; every string is a text node, so none becomes markup. */
export function renderDocument(content: CommentContent): DocumentNode {
  const nodes: DocumentNode[] = [heading(3, content.title)];
  if (content.fields.length > 0) {
    nodes.push(
      bulletList(
        content.fields.map((field) => [
          ...text(`${field.name}:`, [{ type: "strong" }]),
          ...text(` ${field.value}`),
        ]),
      ),
    );
  }
  for (const section of content.sections) nodes.push(...sectionNodes(section));
  return { type: "doc", attrs: { version: 1 }, content: nodes };
}

function sectionNodes(section: Section): DocumentNode[] {
  const body: DocumentNode[] = [];
  if (section.lines.length > 0) {
    body.push(bulletList(section.lines.map((line) => text(line))));
  }
  if (section.table !== undefined) checkTable(section.table);
  if (section.table !== undefined && section.table.columns.length > 0) {
    const { columns, rows } = section.table;
    const row = (type: string, cells: string[]): DocumentNode => ({
      type: "tableRow",
      content: cells.map((cell) => ({
        type,
        content: [paragraph(text(cell))],
      })),
    });
    body.push({
      type: "table",
      content: [
        row("tableHeader", columns),
        ...rows.map((cells) => row("tableCell", cells)),
      ],
    });
  }
  if (section.collapsed === true) {
    return [
      { type: "expand", attrs: { title: section.heading }, content: body },
    ];
  }
  return [heading(4, section.heading), ...body];
}

/** Text nodes for a string; a line break becomes a hard break, as the document format has it. */
function text(value: string, marks?: Array<{ type: string }>): DocumentNode[] {
  return value.split(/\r\n|\r|\n/).flatMap((line, index) => {
    const nodes: DocumentNode[] = index === 0 ? [] : [{ type: "hardBreak" }];
    if (line !== "") {
      nodes.push(
        marks === undefined
          ? { type: "text", text: line }
          : { type: "text", text: line, marks },
      );
    }
    return nodes;
  });
}

function paragraph(content: DocumentNode[]): DocumentNode {
  return { type: "paragraph", content };
}

function heading(level: number, value: string): DocumentNode {
  return { type: "heading", attrs: { level }, content: text(value) };
}

function bulletList(items: DocumentNode[][]): DocumentNode {
  return {
    type: "bulletList",
    content: items.map((inline) => ({
      type: "listItem",
      content: [paragraph(inline)],
    })),
  };
}
