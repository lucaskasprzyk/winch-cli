import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The home directory the tests give git, empty and of this process's own. `GIT_CONFIG_GLOBAL`
 * replaces only the `.gitconfig` of a home: git still reads `.config/git/ignore` and
 * `.config/git/attributes` there, so the home of whoever runs the suite could hide a file from
 * a test or change its bytes.
 */
export const testHome = realpathSync(
  mkdtempSync(join(tmpdir(), "winch-home-")),
);
process.once("exit", () => rmSync(testHome, { recursive: true, force: true }));

/**
 * The process's environment without what points git at settings or at a repository. It is a
 * copy: `process.env` keeps them, so a git that a test starts without these helpers still meets
 * the configuration a layout of check.yml sets.
 */
function withoutGitSettings(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (
      name.startsWith("GIT_CONFIG") ||
      // Without it git looks for its directory in HOME.
      name === "XDG_CONFIG_HOME" ||
      ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"].includes(name)
    ) {
      delete env[name];
    }
  }
  return env;
}

// CI runners have no git identity and may default to another branch name, so every
// repository built here sets what it needs and ignores the machine's git configuration.
// Tests pass the same environment to the code under test when it runs git.
export const gitEnv: NodeJS.ProcessEnv = {
  ...withoutGitSettings(),
  HOME: testHome,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "winch test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "winch test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function writeFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export interface Repos {
  root: string;
  /** The bare repository that plays the remote. */
  origin: string;
  /** A clone of origin, as a developer or a CI job has it. */
  work: string;
  cleanup: () => void;
}

/**
 * Where this process keeps its templates: one bare origin per set of files and default branch,
 * built on first use and removed when the process ends. Node's test runner runs each test file
 * in a process of its own, so a template serves the tests of one file.
 */
let templates: string | undefined;
const templateOf = new Map<string, string>();

/** The directory of this process's templates, while it exists. */
export function templateRoot(): string | undefined {
  return templates;
}

function removeTemplates(): void {
  if (templates !== undefined) {
    rmSync(templates, { recursive: true, force: true });
    templates = undefined;
    templateOf.clear();
  }
}

/**
 * Keeps git from starting its maintenance in a repository. After a commit and after a push into
 * the repository git starts `git maintenance run --auto --detach`, and since git 2.55 that process
 * can outlive the push and remove `objects/maintenance.lock` while a template is being copied
 * (#87). The setting stands in the repository: a push does not pass `-c` settings on to the
 * git that receives it.
 */
function withoutMaintenance(repository: string): void {
  git(repository, "config", "maintenance.auto", "false");
}

/** A bare origin whose default branch holds the given files in one commit, built once. */
function template(
  files: Record<string, string>,
  defaultBranch: string,
): string {
  const key = JSON.stringify([defaultBranch, Object.entries(files)]);
  const known = templateOf.get(key);
  if (known !== undefined) return known;
  if (templates === undefined) {
    templates = realpathSync(mkdtempSync(join(tmpdir(), "winch-template-")));
    process.once("exit", removeTemplates);
  }
  // A directory no earlier build used, removed again if this build fails: a failed build must
  // not keep later templates of the file from being built.
  const root = mkdtempSync(join(templates, "template-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  try {
    mkdirSync(origin);
    git(origin, "init", "--quiet", "--bare");
    withoutMaintenance(origin);
    git(origin, "symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`);

    mkdirSync(seed);
    git(seed, "init", "--quiet");
    withoutMaintenance(seed);
    git(seed, "symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`);
    writeFile(join(seed, "README"), "seed\n");
    for (const [path, text] of Object.entries(files)) {
      writeFile(join(seed, path), text);
    }
    git(seed, "add", "--all");
    git(seed, "commit", "--quiet", "-m", "Seed");
    git(seed, "remote", "add", "origin", origin);
    git(seed, "push", "--quiet", "origin", defaultBranch);
    rmSync(seed, { recursive: true, force: true });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }

  templateOf.set(key, origin);
  return origin;
}

/**
 * A bare remote whose default branch holds the given files in one commit, and a clone of it.
 * The remote is a copy of this process's template for these files, so tests of one file share
 * the seed commit's id but never a directory: the clone is made from the copy, whose path its
 * `origin` names.
 */
export function makeRepos(
  files: Record<string, string>,
  defaultBranch = "main",
): Repos {
  // git and process.cwd() report the resolved path; where the temporary directory is a
  // symlink (macOS: /var -> /private/var), the unresolved one would differ from what they say.
  const source = template(files, defaultBranch);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "winch-repo-")));
  const origin = join(root, "origin.git");
  const work = join(root, "work");

  cpSync(source, origin, { recursive: true });
  git(root, "clone", "--quiet", origin, work);
  return {
    root,
    origin,
    work,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
