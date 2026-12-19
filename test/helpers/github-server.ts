import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface GitHubServer {
  server: Server;
  apiUrl: string;
  /** `METHOD path` of every request, in order. */
  requests: string[];
  pulls: Array<{ number: number; head: string; base: string; body: string }>;
  comments: Array<{ id: number; issue: number; body: string; at: string }>;
  /** The labels issue 1 carries now. */
  labels: Set<string>;
  /**
   * Whether a request with this token is answered 401 `Bad credentials`, as GitHub answers for an
   * expired token; none is until a test sets it. `request` is `METHOD path`, as in `requests`.
   */
  refuse: (request: string, token: string) => boolean;
  /** The commit a pull request's branch is at; a test that reads verdicts sets it. */
  headOf: (branch: string) => string | null;
  /** The native reviews of the pull requests, the oldest first. */
  reviews: Array<{
    pull: number;
    login: string;
    commit: string;
    state: string;
  }>;
  close: () => Promise<void>;
}

/**
 * GitHub played by a server on 127.0.0.1 for winch run as a process: issue 1 of acme/widgets
 * with the labels given, its events (one page), pull requests and comments, with the fields the adapters read.
 * Anything else is a 404.
 */
export async function gitHubServer(item: {
  title: string;
  body: string;
  events?: unknown[];
  /** The labels issue 1 carries now; `winch:ready` alone unless given, as an accepted item. */
  labels?: string[];
  /** When `winch:ready` was set; long before any test unless given. */
  readyAt?: string;
  /** When the description was last edited; never unless given. */
  editedAt?: string;
}): Promise<GitHubServer> {
  const requests: string[] = [];
  const pulls: GitHubServer["pulls"] = [];
  const comments: GitHubServer["comments"] = [];
  const labels = new Set(item.labels ?? ["winch:ready"]);
  const reviews: GitHubServer["reviews"] = [];
  const control: Pick<GitHubServer, "refuse" | "headOf"> = {
    refuse: () => false,
    headOf: () => null,
  };
  let api = "";
  const repo = "/repos/acme/widgets";
  const pullJson = (pull: GitHubServer["pulls"][number]) => ({
    number: pull.number,
    url: `${api}${repo}/pulls/${pull.number}`,
    html_url: `https://github.com/acme/widgets/pull/${pull.number}`,
    state: "open",
    merged: false,
    body: pull.body,
    head: {
      ref: pull.head,
      sha: control.headOf(pull.head),
      repo: { full_name: "acme/widgets" },
    },
    base: {
      ref: pull.base,
      repo: { full_name: "acme/widgets", default_branch: "main" },
    },
  });
  const commentJson = (comment: GitHubServer["comments"][number]) => ({
    id: comment.id,
    issue_url: `${api}${repo}/issues/${comment.issue}`,
    body: comment.body,
    user: { login: "winch[bot]" },
    created_at: comment.at,
  });

  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", "http://stand-in");
      const body = text === "" ? {} : JSON.parse(text);
      // The read of the time of the description's last edit is left out of `requests`: the take
      // makes it on every item. Every other `POST /graphql`, a mutation above all, is recorded.
      const editedAtRead =
        method === "POST" &&
        url.pathname === "/graphql" &&
        typeof body.query === "string" &&
        body.query.includes("lastEditedAt") &&
        !body.query.startsWith("mutation");
      if (!editedAtRead)
        requests.push(`${method} ${url.pathname}${url.search}`);
      const answer = (status: number, data: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(data));
      };
      const path = url.pathname;
      const token = (request.headers.authorization ?? "").replace(
        /^Bearer /,
        "",
      );
      if (control.refuse(`${method} ${path}`, token)) {
        return answer(401, { message: "Bad credentials" });
      }
      let match: RegExpExecArray | null;
      if (editedAtRead) {
        return answer(200, {
          data: {
            repository: {
              nameWithOwner: "acme/widgets",
              issue: { number: 1, lastEditedAt: item.editedAt ?? null },
            },
          },
        });
      }
      if (method === "GET" && path === `${repo}/issues/1`) {
        return answer(200, {
          number: 1,
          url: `${api}${repo}/issues/1`,
          title: item.title,
          body: item.body,
          state: "open",
          labels: [...labels].map((name) => ({ name })),
        });
      }
      if (method === "GET" && path === `${repo}/issues/1/events`) {
        const page = url.searchParams.get("page");
        // The time `winch:ready` was set comes first, so an event of the test for it is later.
        const readySet = {
          event: "labeled",
          actor: { login: "alice" },
          created_at: item.readyAt ?? "2026-01-01T00:00:00Z",
          label: { name: "winch:ready" },
        };
        return answer(
          200,
          page === "1" ? [readySet, ...(item.events ?? [])] : [],
        );
      }
      if (method === "POST" && path === `${repo}/issues/1/labels`) {
        for (const name of body.labels) labels.add(name);
        return answer(
          200,
          [...labels].map((name) => ({ name })),
        );
      }
      match = /^\/repos\/acme\/widgets\/issues\/1\/labels\/([^/]+)$/.exec(path);
      if (method === "DELETE" && match !== null) {
        labels.delete(decodeURIComponent(match[1] as string));
        return answer(
          200,
          [...labels].map((name) => ({ name })),
        );
      }
      if (method === "GET" && path === `${repo}/pulls`) {
        const head = url.searchParams.get("head")?.replace(/^acme:/, "");
        const base = url.searchParams.get("base");
        return answer(
          200,
          pulls
            .filter((pull) => pull.head === head && pull.base === base)
            .map(pullJson),
        );
      }
      if (method === "POST" && path === `${repo}/pulls`) {
        const pull = {
          number: 100 + pulls.length,
          head: body.head,
          base: body.base,
          body: body.body,
        };
        pulls.push(pull);
        return answer(201, pullJson(pull));
      }
      match = /^\/repos\/acme\/widgets\/pulls\/(\d+)$/.exec(path);
      const pull = pulls.find(
        (candidate) => candidate.number === Number(match?.[1]),
      );
      if (match !== null && pull !== undefined) {
        if (method === "PATCH") pull.body = body.body;
        return answer(200, pullJson(pull));
      }
      match = /^\/repos\/acme\/widgets\/pulls\/(\d+)\/reviews$/.exec(path);
      if (method === "GET" && match !== null) {
        const of = Number(match[1]);
        return answer(
          200,
          url.searchParams.get("page") === "1"
            ? reviews
                .filter((review) => review.pull === of)
                .map((review, i) => ({
                  id: 7000 + i,
                  user: { login: review.login },
                  commit_id: review.commit,
                  state: review.state,
                  body: "",
                  submitted_at: new Date().toISOString(),
                }))
            : [],
        );
      }
      match = /^\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/.exec(path);
      if (method === "GET" && match !== null) {
        const issue = Number(match[1]);
        const page = url.searchParams.get("page");
        return answer(
          200,
          page === "1"
            ? comments.filter((c) => c.issue === issue).map(commentJson)
            : [],
        );
      }
      if (method === "POST" && match !== null) {
        const comment = {
          id: 9000 + comments.length,
          issue: Number(match[1]),
          body: body.body,
          at: new Date().toISOString(),
        };
        comments.push(comment);
        return answer(201, commentJson(comment));
      }
      match = /^\/repos\/acme\/widgets\/issues\/comments\/(\d+)$/.exec(path);
      const comment = comments.find(
        (candidate) => candidate.id === Number(match?.[1]),
      );
      if (match !== null && comment !== undefined) {
        if (method === "PATCH") comment.body = body.body;
        return answer(200, commentJson(comment));
      }
      return answer(404, { message: "Not Found" });
    });
  });
  // winch runs in this process and blocks it while git runs. After 5 seconds of that
  // the server would close the idle connection just as winch's next request goes out on it.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  api = `http://127.0.0.1:${port}`;
  return Object.assign(control, {
    server,
    apiUrl: api,
    requests,
    pulls,
    comments,
    labels,
    reviews,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  });
}
