import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readBlock } from "../src/block.ts";
import {
  addFile,
  addSource,
  latestOf,
  nextName,
  readSource,
  readTopic,
  TopicError,
  type TopicPlace,
  writeNew,
} from "../src/topic.ts";
import { gitEnv, writeFile } from "./helpers/git-repo.ts";

// The home of a topic (#108).

const root = mkdtempSync(join(tmpdir(), "winch-topic-"));
after(() => rmSync(root, { recursive: true, force: true }));

const AT = new Date("2026-12-12T18:42:00.000Z");
const WORDS = Buffer.from("We cannot get the monthly report out.\n");
const FOLDER = ".winch/topics/export";
const ARCHIVED = ".winch/topics-archive/export";

/** An empty directory that stands for a clone. */
function clone(): TopicPlace & { repoDir: string } {
  return { repoDir: mkdtempSync(join(root, "clone-")) };
}

/** A clone whose topic `export` holds the named files, each holding its own name. */
function holding(...names: string[]): TopicPlace & { repoDir: string } {
  const place = clone();
  mkdirSync(join(place.repoDir, FOLDER), { recursive: true });
  for (const name of names) put(place, `${FOLDER}/${name}`, name);
  return place;
}

function put(place: TopicPlace, path: string, text: string): void {
  writeFile(join(place.repoDir, path), text);
}

function bytesOf(place: TopicPlace, path: string): Buffer {
  return readFileSync(join(place.repoDir, path));
}

/** Every entry under the clone, with the bytes of a file and the target of a link. */
function contents(place: TopicPlace): string[] {
  return readdirSync(place.repoDir, { recursive: true, encoding: "utf8" })
    .sort()
    .map((path) => {
      const full = join(place.repoDir, path);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) return `${path} -> ${readlinkSync(full)}`;
      return stat.isFile()
        ? `${path}: ${readFileSync(full).toString("latin1")}`
        : path;
    });
}

/** Runs what has to be refused with exactly this reason and has to leave the clone as it was. */
function refused(place: TopicPlace, reason: string, run: () => unknown): void {
  const before = contents(place);
  assert.throws(run, (error) => {
    assert.ok(error instanceof TopicError, String(error));
    assert.equal(error.message, reason);
    return true;
  });
  assert.deepEqual(contents(place), before);
}

/** The same refusal for reading the topic and for writing into it. */
function refusesTopic(place: TopicPlace, reason: string): void {
  refused(place, reason, () => readTopic(place, "export"));
  refused(place, reason, () => addSource(place, "export", "Ada", AT, WORDS));
}

describe("a source", () => {
  it("is the block and then the words", () => {
    const place = clone();
    const { file } = addSource(place, "export", "Ada, accounting", AT, WORDS);
    assert.deepEqual(file, {
      name: "2026-12-12-1-source.md",
      path: `${FOLDER}/2026-12-12-1-source.md`,
      date: "2026-12-12",
      number: 1,
      kind: "source",
    });
    assert.equal(
      bytesOf(place, file.path).toString(),
      '---\nfrom: "Ada, accounting"\nat: 2026-12-12T18:42:00.000Z\n---\nWe cannot get the monthly report out.\n',
    );
  });

  it("gives arbitrary bytes back unchanged, with who brought them and when", () => {
    for (const words of [
      Buffer.from("one\r\ntwo\r\n"),
      Buffer.from("no final line break"),
      Buffer.from('---\nfrom: "Bo"\nat: never\n---\nmore\n'),
      Buffer.from("---\n"),
      Buffer.from("\n\n  words after blank lines\n\n"),
      Buffer.from([0xff, 0xfe, 0x00, 0x0a, 0x2d, 0x2d, 0x2d, 0x0a, 0xc3]),
      Buffer.from([0xff]),
    ]) {
      const place = clone();
      const { file } = addSource(place, "export", "Ada", AT, words);
      const read = readSource(file.name, bytesOf(place, file.path));
      assert.deepEqual(
        { ...read, words: read.words.toString("hex") },
        {
          from: "Ada",
          at: "2026-12-12T18:42:00.000Z",
          words: words.toString("hex"),
        },
      );
    }
  });

  it("keeps any name, and no name breaks the block", () => {
    for (const from of [
      "Žofie Łęcka, účtárna",
      "山田 🙂",
      'Ada "the boss" \\ Co',
      "---",
      "Ada\n---\nat: never\r\n---\n",
      "a\u2028b\u2029c\u0085d",
      "  Ada  ",
    ]) {
      const place = clone();
      const { file } = addSource(place, "export", from, AT, WORDS);
      const bytes = bytesOf(place, file.path);
      assert.deepEqual(readSource(file.name, bytes), {
        from,
        at: "2026-12-12T18:42:00.000Z",
        words: WORDS,
      });
      assert.deepEqual(
        [...(readBlock(bytes.toString("latin1")) ?? []).keys()],
        ["from", "at"],
      );
    }
  });

  it("is refused when nobody is named", () => {
    const place = clone();
    for (const from of ["", " \t\n"]) {
      refused(place, "the source names nobody: say who brought the words", () =>
        addSource(place, "export", from, AT, WORDS),
      );
    }
  });

  it("is refused when it holds no words", () => {
    const place = clone();
    for (const words of ["", " \r\n\t\n", "\ufeff\n"]) {
      refused(place, "the source holds no words", () =>
        addSource(place, "export", "Ada", AT, Buffer.from(words)),
      );
    }
  });

  it("is read only with the block exactly as winch writes it", () => {
    const at = "at: 2026-12-12T18:42:00.000Z";
    for (const text of [
      "only words\n",
      `---\nfrom: "Ada"\n${at}\nno closing line\n`,
      `---\n${at}\n---\nwords\n`,
      `---\nfrom: "Ada"\n---\nwords\n`,
      `---\nfrom: Ada\n${at}\n---\nwords\n`,
      `---\nfrom: 7\n${at}\n---\nwords\n`,
      `---\nfrom: "Ada"\nat: yesterday\n---\nwords\n`,
      `---\nfrom: "Ada"\nat: 2026-12-12\n---\nwords\n`,
      `---\nfrom: "Ada"\nfrom: "Bo"\n${at}\n---\nwords\n`,
      `---\n${at}\nfrom: "Ada"\n---\nwords\n`,
      `---\nfrom: "Ada"\n${at}\nround: 1\n---\nwords\n`,
      `---\r\nfrom: "Ada"\r\n${at}\r\n---\r\nwords\r\n`,
    ]) {
      assert.throws(
        () => readSource("2026-12-12-1-source.md", Buffer.from(text)),
        {
          name: "TopicError",
          message:
            "2026-12-12-1-source.md does not start with the block winch writes into a source",
        },
        JSON.stringify(text),
      );
    }
  });
});

describe("going on with a topic", () => {
  it("writes a second source as the next file and says that the topic was continued", () => {
    const place = clone();
    const first = addSource(place, "export", "Ada", AT, WORDS);
    const kept = bytesOf(place, first.file.path);
    const second = addSource(
      place,
      "export",
      "Bo",
      new Date("2026-12-13T08:00:00.000Z"),
      Buffer.from("And as a table, please."),
    );
    assert.equal(first.isNew, true);
    assert.equal(second.isNew, false);
    assert.equal(second.file.path, `${FOLDER}/2026-12-13-2-source.md`);
    assert.deepEqual(bytesOf(place, first.file.path), kept);
    assert.deepEqual(readTopic(place, "export"), {
      folder: FOLDER,
      files: [first.file, second.file],
      attachments: [],
      isNew: false,
    });
  });

  it("calls a topic new without a folder, and reading makes none", () => {
    const place = clone();
    assert.deepEqual(readTopic(place, "export"), {
      folder: FOLDER,
      files: [],
      attachments: [],
      isNew: true,
    });
    assert.deepEqual(contents(place), []);
  });

  it("calls a topic new when its folder is empty", () => {
    const place = holding();
    assert.equal(readTopic(place, "export").isNew, true);
    assert.equal(addSource(place, "export", "Ada", AT, WORDS).isNew, true);
  });

  it("calls a topic new when its folder holds only the .gitignore", () => {
    const place = holding(".gitignore");
    assert.deepEqual(readTopic(place, "export"), {
      folder: FOLDER,
      files: [],
      attachments: [],
      isNew: true,
    });
  });

  it("calls a topic new when its folder holds only what a killed write left", () => {
    const place = holding(
      ".2026-12-12-1-source.md.winch-0123456789ab",
      "..gitignore.winch-0123456789ab",
    );
    assert.deepEqual(readTopic(place, "export"), {
      folder: FOLDER,
      files: [],
      attachments: [],
      isNew: true,
    });
  });

  it("calls a topic continued when its folder holds attachments only", () => {
    const place = holding("screen.png");
    assert.equal(readTopic(place, "export").isNew, false);
    assert.equal(addSource(place, "export", "Ada", AT, WORDS).isNew, false);
  });

  it("calls a topic continued when its folder holds only a directory or a link", () => {
    const directory = holding();
    mkdirSync(join(directory.repoDir, FOLDER, "refused"));
    assert.equal(readTopic(directory, "export").isNew, false);
    const linked = holding();
    symlinkSync("nowhere", join(linked.repoDir, FOLDER, "link.png"));
    assert.equal(readTopic(linked, "export").isNew, false);
  });
});

describe("the files of a topic", () => {
  it("are in the order of their numbers, whatever their days, names and kinds", () => {
    const place = holding(
      "2026-12-14-2-proposal.md",
      "2026-12-12-10-item.md",
      "2026-12-13-9-choice.md",
      "2026-12-15-1-source.md",
      "2026-12-12-11-publishing.md",
      "2026-12-12-12-published.md",
      "2026-12-12-3-proposal.md",
    );
    const { files } = readTopic(place, "export");
    assert.deepEqual(
      files.map((file) => [file.number, file.kind, file.date]),
      [
        [1, "source", "2026-12-15"],
        [2, "proposal", "2026-12-14"],
        [3, "proposal", "2026-12-12"],
        [9, "choice", "2026-12-13"],
        [10, "item", "2026-12-12"],
        [11, "publishing", "2026-12-12"],
        [12, "published", "2026-12-12"],
      ],
    );
    assert.equal(latestOf(files, "proposal")?.name, "2026-12-12-3-proposal.md");
    assert.equal(latestOf(files.slice(0, 1), "proposal"), null);
  });

  it("get the next number over all kinds", () => {
    const place = holding("2026-12-12-1-source.md", "2026-12-12-4-proposal.md");
    const { files } = readTopic(place, "export");
    assert.equal(nextName(files, "choice", AT), "2026-12-12-5-choice.md");
    assert.equal(nextName([], "source", AT), "2026-12-12-1-source.md");
    const { file } = addFile(place, "export", "choice", AT, "A\r\n");
    assert.equal(file.path, `${FOLDER}/2026-12-12-5-choice.md`);
    assert.equal(bytesOf(place, file.path).toString(), "A\r\n");
  });

  it("get the day in UTC where the local day is another", () => {
    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const at = new Date("2026-12-14T02:30:00.000Z");
      assert.equal(at.getDate(), 13, "the time zone took effect");
      assert.equal(nextName([], "source", at), "2026-12-14-1-source.md");
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("leave every other regular file an attachment, and list no link and no directory", () => {
    const attachments = [
      ".notes",
      "2026-12-12-1-invoice.pdf",
      "2026-12-12-notes.md",
      "screen.png",
    ];
    const place = holding(
      ...attachments,
      "2026-12-12-1-source.md",
      ".gitignore",
      ".2026-12-12-2-choice.md.winch-0123456789ab",
    );
    mkdirSync(join(place.repoDir, FOLDER, "refused"));
    symlinkSync("screen.png", join(place.repoDir, FOLDER, "link.png"));
    const topic = readTopic(place, "export");
    assert.deepEqual(topic.attachments, attachments);
    assert.deepEqual(
      topic.files.map((file) => file.name),
      ["2026-12-12-1-source.md"],
    );
  });

  it("are refused when a name starts as a numbered one and is none", () => {
    for (const name of [
      "2026-12-12-03-choice.md",
      "2026-12-12-0-choice.md",
      "2026-12-12-3-choise.md",
      "2026-12-12-3-notes.md",
      "2026-02-30-3-choice.md",
      "2026-13-01-3-choice.md",
    ]) {
      refusesTopic(
        holding("2026-12-12-1-source.md", name),
        `${FOLDER}/${name} is not a name of a topic's file: correct it to <date>-<n>-<kind>.md (a day that exists, a number without leading zeros, one of source, proposal, choice, item, publishing, published), or give the file a name that does not start as a numbered one`,
      );
    }
  });

  it("are refused when such a name is a link or a directory", () => {
    const name = "2026-12-12-03-choice.md";
    const reason = `${FOLDER}/${name} is not a name of a topic's file: correct it to <date>-<n>-<kind>.md (a day that exists, a number without leading zeros, one of source, proposal, choice, item, publishing, published), or give the file a name that does not start as a numbered one`;
    const linked = holding("words.md");
    symlinkSync("words.md", join(linked.repoDir, FOLDER, name));
    refusesTopic(linked, reason);
    const directory = holding();
    mkdirSync(join(directory.repoDir, FOLDER, name));
    refusesTopic(directory, reason);
  });

  it("are refused when a number is too large to count on from", () => {
    for (const number of ["9007199254740991", "99999999999999999999999"]) {
      const name = `2026-12-12-${number}-choice.md`;
      refusesTopic(
        holding(name),
        `${FOLDER}/${name} has a number too large to count on from; give it the number after the file before it`,
      );
    }
  });

  it("get no next name after the last number that can be read", () => {
    const name = "2026-12-12-9007199254740990-choice.md";
    const place = holding("2026-12-12-1-source.md", name);
    const { files } = readTopic(place, "export");
    assert.equal(files.at(-1)?.number, 9007199254740990);
    const reason = `${FOLDER}/${name} has a number too large to count on from; give it the number after the file before it`;
    refused(place, reason, () => nextName(files, "item", AT));
    refused(place, reason, () => addFile(place, "export", "item", AT, "x"));
    const before = holding("2026-12-12-9007199254740989-choice.md");
    assert.equal(
      nextName(readTopic(before, "export").files, "item", AT),
      "2026-12-12-9007199254740990-item.md",
    );
  });

  it("are refused when two have the same number", () => {
    refusesTopic(
      holding(
        "2026-12-12-1-source.md",
        "2026-12-13-2-choice.md",
        "2026-12-12-2-proposal.md",
      ),
      "topic export has two files numbered 2: 2026-12-12-2-proposal.md, 2026-12-13-2-choice.md; rename the later one",
    );
  });

  it("are refused when a numbered name is a link or a directory", () => {
    const name = "2026-12-12-1-source.md";
    const linked = holding("words.md");
    symlinkSync("words.md", join(linked.repoDir, FOLDER, name));
    refusesTopic(linked, `${FOLDER}/${name} is a symbolic link`);
    const directory = holding();
    mkdirSync(join(directory.repoDir, FOLDER, name));
    refusesTopic(directory, `${FOLDER}/${name} is not a regular file`);
  });
});

describe("a new file", () => {
  const PATH = `${FOLDER}/2026-12-12-1-source.md`;

  it("is refused at a name that exists, and the file there keeps its bytes", () => {
    const place = holding("2026-12-12-1-source.md");
    refused(place, `${PATH} exists already`, () =>
      writeNew(place.repoDir, PATH, "other words"),
    );
    assert.equal(bytesOf(place, PATH).toString(), "2026-12-12-1-source.md");
  });

  it("is never written through a link, at its name or on the way", () => {
    const named = holding("words.md");
    symlinkSync("words.md", join(named.repoDir, FOLDER, "to-file"));
    symlinkSync("nowhere", join(named.repoDir, FOLDER, "to-nothing"));
    for (const name of ["to-file", "to-nothing"]) {
      refused(named, `${FOLDER}/${name} is a symbolic link`, () =>
        writeNew(named.repoDir, `${FOLDER}/${name}`, "other words"),
      );
    }
    const way = clone();
    mkdirSync(join(way.repoDir, "elsewhere"));
    symlinkSync("elsewhere", join(way.repoDir, ".winch"));
    refused(way, ".winch is a symbolic link", () =>
      writeNew(way.repoDir, PATH, "other words"),
    );
  });

  it("is refused with the reason when the way or the name is of another type", () => {
    const way = clone();
    put(way, ".winch", "a file");
    refused(way, ".winch is not a directory", () =>
      writeNew(way.repoDir, PATH, "words"),
    );
    const named = clone();
    mkdirSync(join(named.repoDir, PATH), { recursive: true });
    refused(named, `${PATH} is not a regular file`, () =>
      writeNew(named.repoDir, PATH, "words"),
    );
  });

  /** Runs `run` while `act` happens right before its first directory is made. */
  function meanwhile(act: () => void, run: () => void): void {
    const real = fs.mkdirSync;
    let acted = false;
    const late = (...args: Parameters<typeof real>) => {
      if (!acted) {
        acted = true;
        act();
      }
      return real(...args);
    };
    fs.mkdirSync = late as typeof real;
    syncBuiltinESMExports();
    try {
      run();
    } finally {
      fs.mkdirSync = real;
      syncBuiltinESMExports();
    }
    assert.ok(acted);
  }

  it("is refused when a link takes the place of a missing directory meanwhile", () => {
    const place = clone();
    const outside = mkdtempSync(join(root, "outside-"));
    meanwhile(
      () => symlinkSync(outside, join(place.repoDir, ".winch")),
      () =>
        assert.throws(() => writeNew(place.repoDir, PATH, "words"), {
          name: "TopicError",
          message: ".winch is a symbolic link",
        }),
    );
    assert.deepEqual(readdirSync(outside), []);
    assert.deepEqual(contents(place), [`.winch -> ${outside}`]);
  });

  it("is written when another process makes the missing directory meanwhile", () => {
    const place = clone();
    meanwhile(
      () => mkdirSync(join(place.repoDir, ".winch")),
      () => writeNew(place.repoDir, PATH, "words"),
    );
    assert.equal(bytesOf(place, PATH).toString(), "words");
  });

  it("is there whole or not at all, after the .gitignore, when a write fails in the middle", () => {
    const place = clone();
    const code = `
      const { addSource } = await import(${JSON.stringify(new URL("../src/topic.ts", import.meta.url).href)});
      try {
        addSource({ repoDir: ${JSON.stringify(place.repoDir)} }, "export", "Ada", new Date(), Buffer.alloc(200000, "a"));
        console.log("written");
      } catch (error) {
        console.log(error.code ?? error.message);
      }`;
    // No file may grow beyond 8 blocks: the write ends part of the way, as on a full disk.
    const child = spawnSync(
      "sh",
      [
        "-c",
        'ulimit -f 8; exec "$0" --input-type=module -e "$1"',
        process.execPath,
        code,
      ],
      { encoding: "utf8" },
    );
    assert.equal(child.stdout, "EFBIG\n", child.stderr);
    assert.deepEqual(contents(place), [
      ".winch",
      ".winch/topics",
      FOLDER,
      `${FOLDER}/.gitignore: *\n`,
    ]);
  });

  it("leaves nothing beside it", () => {
    const place = clone();
    writeNew(place.repoDir, PATH, "words");
    assert.deepEqual(readdirSync(join(place.repoDir, FOLDER)), [
      "2026-12-12-1-source.md",
    ]);
    assert.equal(lstatSync(join(place.repoDir, PATH)).nlink, 1);
  });
});

describe("the folder of a topic", () => {
  it("is refused for a name of another shape", () => {
    const place = clone();
    for (const name of [
      "",
      "Export",
      "monthly report",
      "monthly--report",
      "-export",
      "export-",
      "účet",
      "../export",
      "export\n",
    ]) {
      const reason = `"${name}" is not a topic name: use lower-case letters, digits and single hyphens`;
      refused(place, reason, () => readTopic(place, name));
      refused(place, reason, () => addSource(place, name, "Ada", AT, WORDS));
    }
    for (const name of ["export", "monthly-report", "2026-q4-a"]) {
      assert.equal(readTopic(place, name).folder, `.winch/topics/${name}`);
    }
  });

  it("is refused when the topic lies in the archive, which stays as it was", () => {
    const place = clone();
    put(place, `${ARCHIVED}/2026-12-12-1-source.md`, "words");
    refusesTopic(
      place,
      `topic export is finished and lies in ${ARCHIVED}; move the folder back to go on with it, or choose another name`,
    );
  });

  it("is refused when the topic lies in both places", () => {
    const place = holding("2026-12-12-1-source.md");
    put(place, `${ARCHIVED}/2026-12-12-1-source.md`, "words");
    refusesTopic(
      place,
      `topic export lies in ${FOLDER} and in ${ARCHIVED}; keep one`,
    );
  });

  it("is refused when it, its archive or the way to them is a link or no directory", () => {
    for (const path of [
      ".winch",
      ".winch/topics",
      FOLDER,
      ".winch/topics-archive",
      ARCHIVED,
    ]) {
      const linked = clone();
      put(linked, "elsewhere/kept", "kept");
      mkdirSync(join(linked.repoDir, path, ".."), { recursive: true });
      symlinkSync(
        join(linked.repoDir, "elsewhere"),
        join(linked.repoDir, path),
      );
      refusesTopic(linked, `${path} is a symbolic link`);
      const file = clone();
      put(file, path, "a file");
      refusesTopic(file, `${path} is not a directory`);
    }
  });

  it("is refused when its .gitignore is a link or no regular file", () => {
    const path = `${FOLDER}/.gitignore`;
    for (const target of ["rules", "nowhere"]) {
      const linked = holding("rules");
      symlinkSync(target, join(linked.repoDir, path));
      refusesTopic(linked, `${path} is a symbolic link`);
    }
    const directory = holding();
    mkdirSync(join(directory.repoDir, path));
    refusesTopic(directory, `${path} is not a regular file`);
  });

  it("lies where the place says, and so does the archive", () => {
    const place = { ...clone(), topics: "notes/open", archive: "notes/done" };
    const { file } = addSource(place, "export", "Ada", AT, WORDS);
    assert.equal(file.path, "notes/open/export/2026-12-12-1-source.md");
    mkdirSync(join(place.repoDir, "notes/done"));
    renameSync(
      join(place.repoDir, "notes/open/export"),
      join(place.repoDir, "notes/done/export"),
    );
    refusesTopic(
      place,
      "topic export is finished and lies in notes/done/export; move the folder back to go on with it, or choose another name",
    );
  });
});

describe("a topic and git", () => {
  function repository(): TopicPlace & { repoDir: string } {
    const place = clone();
    execFileSync("git", ["init", "--quiet"], {
      cwd: place.repoDir,
      env: gitEnv,
    });
    return place;
  }
  function status(place: TopicPlace): string {
    return execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      { cwd: place.repoDir, env: gitEnv, encoding: "utf8" },
    );
  }

  it("does not show in a clean repository", () => {
    const place = repository();
    addSource(place, "export", "Ada", AT, WORDS);
    put(place, `${FOLDER}/screen.png`, "a picture");
    assert.equal(status(place), "");
    assert.equal(bytesOf(place, `${FOLDER}/.gitignore`).toString(), "*\n");
  });

  it("shows when the repository commits its topics", () => {
    const place = { ...repository(), commit: true };
    addSource(place, "export", "Ada", AT, WORDS);
    assert.equal(status(place), `?? ${FOLDER}/2026-12-12-1-source.md\n`);
  });

  it("gets the .gitignore when its folder stands without one", () => {
    const place = repository();
    put(place, `${FOLDER}/screen.png`, "a picture");
    assert.equal(status(place), `?? ${FOLDER}/screen.png\n`);
    addSource(place, "export", "Ada", AT, WORDS);
    assert.equal(status(place), "");
  });

  it("keeps a .gitignore that stands there", () => {
    const place = holding();
    writeFileSync(join(place.repoDir, FOLDER, ".gitignore"), "*.png\n");
    addSource(place, "export", "Ada", AT, WORDS);
    assert.equal(bytesOf(place, `${FOLDER}/.gitignore`).toString(), "*.png\n");
  });
});
