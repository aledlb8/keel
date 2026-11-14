import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createProber,
  fileOpening,
  findPaths,
  formatDroppedPaths,
  isImageFile,
  isLinkGesture,
  joinPath,
  normalizePath,
  opensWithSystem,
  pathCandidates,
  pathsInSelection,
  pickLinks,
  plausiblePath,
  projectHolding,
  quotePath,
  relativeTo,
  uriTarget,
  type PathMatch,
} from "./terminalLinks.ts";

/** What a pane would link if every path in `exist` were a file and nothing else was. */
function links(text: string, exist?: readonly string[]) {
  const found = findPaths(text).map((match) => ({
    match,
    target: exist === undefined || exist.includes(match.path) ? match : null,
  }));
  return pickLinks(found).map(({ match }) => ({
    text: text.slice(match.start, match.end),
    path: match.path,
    line: match.line,
    column: match.column,
  }));
}

/** The one link in `text`, assuming the path in it exists. */
function only(text: string, exist?: readonly string[]) {
  const found = links(text, exist);
  assert.equal(found.length, 1, `expected one link in ${JSON.stringify(text)}: ${JSON.stringify(found)}`);
  return found[0]!;
}

function nothingIn(text: string) {
  assert.deepEqual(findPaths(text), [], `expected no paths in ${JSON.stringify(text)}`);
}

describe("findPaths: shapes of path", () => {
  it("reads relative paths with a line and column", () => {
    assert.deepEqual(only("src/lib/tree.ts:42:7"), {
      text: "src/lib/tree.ts:42:7",
      path: "src/lib/tree.ts",
      line: 42,
      column: 7,
    });
    assert.deepEqual(only("src/lib/tree.ts:42"), {
      text: "src/lib/tree.ts:42",
      path: "src/lib/tree.ts",
      line: 42,
      column: undefined,
    });
  });

  it("reads dotted, parent and backslashed relative paths", () => {
    assert.equal(only("./a/b.rs").path, "./a/b.rs");
    assert.equal(only("../x/y.ts").path, "../x/y.ts");
    assert.equal(only("a\\b\\c.cs").path, "a\\b\\c.cs");
    assert.equal(only(".\\src\\a.ts").path, ".\\src\\a.ts");
  });

  it("reads absolute windows paths with either separator", () => {
    assert.equal(only("C:\\code\\app\\Foo.cs").path, "C:\\code\\app\\Foo.cs");
    assert.deepEqual(only("c:/code/app/foo.ts:3"), {
      text: "c:/code/app/foo.ts:3",
      path: "c:/code/app/foo.ts",
      line: 3,
      column: undefined,
    });
  });

  it("reads home and posix absolute paths", () => {
    assert.equal(only("~/notes/todo.md").path, "~/notes/todo.md");
    assert.equal(only("~\\notes\\todo.md").path, "~\\notes\\todo.md");
    assert.deepEqual(only("/usr/src/app/main.c:3:9"), {
      text: "/usr/src/app/main.c:3:9",
      path: "/usr/src/app/main.c",
      line: 3,
      column: 9,
    });
    assert.equal(only("/c/Users/dev/a.ts").path, "/c/Users/dev/a.ts");
  });

  it("reads a bare file name only when it has an extension", () => {
    assert.equal(only("README.md").path, "README.md");
    assert.equal(only(".env").path, ".env");
    assert.equal(only("main.go:12:3: undefined: x").line, 12);
    nothingIn("Makefile");
    nothingIn("hello world");
  });

  it("keeps the brackets frameworks put in folder names", () => {
    assert.equal(only("app/[slug]/page.tsx").path, "app/[slug]/page.tsx");
    assert.equal(only("app/(marketing)/page.tsx").path, "app/(marketing)/page.tsx");
    assert.equal(only("pages/{id}.vue").path, "pages/{id}.vue");
  });
});

describe("findPaths: locations", () => {
  it("reads tsc and MSBuild locations", () => {
    assert.deepEqual(only("src/a.ts(12,3): error TS2322: Type 'x' is not assignable"), {
      text: "src/a.ts(12,3)",
      path: "src/a.ts",
      line: 12,
      column: 3,
    });
    assert.deepEqual(only("C:\\x\\Foo.cs(12,3,12,9): error CS1002: ; expected"), {
      text: "C:\\x\\Foo.cs(12,3,12,9)",
      path: "C:\\x\\Foo.cs",
      line: 12,
      column: 3,
    });
    assert.equal(only("src/a.ts(7)").line, 7);
  });

  it("reads GitHub-style anchors", () => {
    assert.deepEqual(only("src/a.ts#L12"), {
      text: "src/a.ts#L12",
      path: "src/a.ts",
      line: 12,
      column: undefined,
    });
    assert.equal(only("src/a.ts#L12C4").column, 4);
    assert.equal(only("src/a.ts#L12-L20").line, 12);
  });

  it("leaves an error's trailing colon outside the link", () => {
    assert.deepEqual(only("file.ts:12:3: error: expected ';'"), {
      text: "file.ts:12:3",
      path: "file.ts",
      line: 12,
      column: 3,
    });
    assert.equal(only("src/a.ts:12: warning").text, "src/a.ts:12");
  });

  it("reads Python, .NET, Node and Rust traces", () => {
    assert.deepEqual(only('  File "C:\\app\\main.py", line 12, in <module>'), {
      text: "C:\\app\\main.py",
      path: "C:\\app\\main.py",
      line: 12,
      column: undefined,
    });
    assert.equal(only("   at Foo.Bar() in C:\\app\\Foo.cs:line 42").line, 42);
    assert.deepEqual(only("    at render (C:\\app\\src\\view.js:10:5)"), {
      text: "C:\\app\\src\\view.js:10:5",
      path: "C:\\app\\src\\view.js",
      line: 10,
      column: 5,
    });
    assert.equal(only("  --> src/main.rs:10:5").path, "src/main.rs");
  });

  it("reads Node's file URLs as paths", () => {
    const found = findPaths("    at file:///C:/app/a.mjs:10:5");
    assert.equal(found.length, 1);
    assert.equal(found[0]!.path, "C:\\app\\a.mjs");
    assert.equal(found[0]!.line, 10);
    assert.equal(found[0]!.column, 5);
  });

  it("ignores a range's end and stray numbers after the line", () => {
    assert.equal(only("src/a.ts:12-15").line, 12);
    nothingIn("a:12abc");
  });
});

describe("findPaths: what surrounds a path", () => {
  it("drops sentence punctuation", () => {
    assert.equal(only("See src/a.ts.").text, "src/a.ts");
    assert.equal(only("Edit src/a.ts!").text, "src/a.ts");
    assert.equal(only("src/a.ts:42.").text, "src/a.ts:42");
  });

  it("drops quotes and brackets around a path", () => {
    for (const text of [
      "(src/a.ts)",
      "[src/a.ts]",
      "{src/a.ts}",
      "<src/a.ts>",
      "`src/a.ts`",
      "'src/a.ts'",
      '"src/a.ts"',
      "**src/a.ts**",
      "(see src/a.ts).",
    ]) {
      assert.equal(only(text).text, "src/a.ts", text);
    }
    assert.equal(only("(src/a.ts:12)").text, "src/a.ts:12");
  });

  it("finds every path in a sentence", () => {
    assert.deepEqual(
      links("I changed src/x.ts:42, README.md and C:\\code\\b.cs; done.").map((link) => link.text),
      ["src/x.ts:42", "README.md", "C:\\code\\b.cs"],
    );
    assert.deepEqual(
      links("files: a.ts, b.ts and c.ts.").map((link) => link.path),
      ["a.ts", "b.ts", "c.ts"],
    );
  });

  it("splits a flag from its value", () => {
    assert.equal(only("--config=src/app.json").path, "src/app.json");
  });

  it("finds the file an agent names in a call", () => {
    assert.deepEqual(only("● Update(src/lib/tree.ts)", ["src/lib/tree.ts"]), {
      text: "src/lib/tree.ts",
      path: "src/lib/tree.ts",
      line: undefined,
      column: undefined,
    });
    assert.equal(only("Read(src/a.ts:12)", ["src/a.ts"]).text, "src/a.ts:12");
    assert.equal(only("look at @src/a.ts", ["src/a.ts"]).text, "src/a.ts");
  });

  it("finds both halves of a markdown link", () => {
    assert.equal(only("[the tree](src/lib/tree.ts)", ["src/lib/tree.ts"]).text, "src/lib/tree.ts");
    assert.equal(only("[src/a.ts](src/b.ts)", ["src/a.ts"]).text, "src/a.ts");
  });

  it("takes a quoted path with spaces whole", () => {
    assert.deepEqual(only('"C:\\Program Files\\App\\log.txt"', ["C:\\Program Files\\App\\log.txt"]), {
      text: "C:\\Program Files\\App\\log.txt",
      path: "C:\\Program Files\\App\\log.txt",
      line: undefined,
      column: undefined,
    });
    assert.equal(only("'src/my file.ts':12", ["src/my file.ts"]).line, 12);
  });

  it("does not treat apostrophes as quotes", () => {
    const found = findPaths("it's in src/a.ts and isn't");
    assert.ok(found.every((match) => !match.path.includes(" ")), JSON.stringify(found));
    assert.ok(found.some((match) => match.path === "src/a.ts"));
  });
});

describe("findPaths: what is not a path", () => {
  it("skips times, versions, addresses and numbers", () => {
    for (const text of [
      "12:30",
      "12:30:45",
      "12:30:45.123",
      "v1.2.3",
      "1.2.3",
      "1.2.3-beta",
      "react@19.2.8",
      "python3.11",
      "127.0.0.1:8080",
      "localhost:3000",
      "3.14",
      "0.5s",
      "2026-11-14T12:30:00Z",
    ]) {
      nothingIn(text);
    }
  });

  it("skips dates, fractions and lone punctuation", () => {
    for (const text of ["2026/11/14", "1/2", "50/50", "//", "->", "=>", "...", "./", "~"]) {
      nothingIn(text);
    }
  });

  it("leaves URLs to the web-link provider", () => {
    for (const text of [
      "https://github.com/a/b/blob/main/src/x.ts#L12",
      "see http://localhost:1420/src/a.ts for it",
      "(https://example.com/docs/a.md)",
    ]) {
      const found = findPaths(text);
      const url = /\w+:\/\/\S+/.exec(text)!;
      assert.ok(
        found.every((match) => match.end <= url.index || match.start >= url.index + url[0].length),
        `${text}: ${JSON.stringify(found)}`,
      );
    }
  });

  it("never offers a network share", () => {
    nothingIn("\\\\server\\share\\x.txt");
    nothingIn("//server/share/x.txt");
    assert.equal(uriTarget("file://server/share/x.txt"), null);
    assert.equal(uriTarget("file:////server/share/x.txt"), null);
  });

  it("skips folders and code", () => {
    nothingIn("src/");
    nothingIn("console.log(x)");
    nothingIn("useWorkspace.getState().openFileAt(rel,");
  });
});

describe("plausiblePath", () => {
  it("takes files and refuses everything else", () => {
    assert.equal(plausiblePath("src/a.ts"), true);
    assert.equal(plausiblePath("C:\\x\\y"), true);
    assert.equal(plausiblePath("src/a.ts:12"), false);
    assert.equal(plausiblePath("a*b.ts"), false);
    assert.equal(plausiblePath("x".repeat(600) + ".ts"), false);
  });
});

describe("pickLinks", () => {
  const match = (start: number, end: number, path = "p"): PathMatch => ({ start, end, path });

  it("keeps the longest of overlapping candidates that exist", () => {
    const picked = pickLinks([
      { match: match(0, 10, "long"), target: "L" },
      { match: match(2, 6, "inner"), target: "I" },
      { match: match(12, 15, "next"), target: "N" },
      { match: match(11, 20, "missing"), target: null },
    ]);
    assert.deepEqual(
      picked.map((item) => item.target),
      ["L", "N"],
    );
  });

  it("falls back to an inner candidate when the outer one is not a file", () => {
    const picked = pickLinks([
      { match: match(0, 10), target: null },
      { match: match(2, 6), target: "inner" },
    ]);
    assert.deepEqual(picked.map((item) => item.target), ["inner"]);
  });
});

describe("normalizePath and joinPath", () => {
  it("collapses dots on windows", () => {
    assert.equal(normalizePath("C:/code/./app/../x.ts", true), "C:\\code\\x.ts");
    assert.equal(normalizePath("C:\\..\\x", true), "C:\\x");
    assert.equal(joinPath("C:\\code\\keel", "src/a.ts", true), "C:\\code\\keel\\src\\a.ts");
    assert.equal(joinPath("C:\\code\\keel\\src", "..\\README.md", true), "C:\\code\\keel\\README.md");
  });

  it("collapses dots on posix and keeps home", () => {
    assert.equal(normalizePath("/home/dev/./x/../y.ts", false), "/home/dev/y.ts");
    assert.equal(normalizePath("~/a/../b.md", false), "~/b.md");
    assert.equal(normalizePath("~\\a\\b.md", true), "~\\a\\b.md");
    assert.equal(normalizePath("a/../../b", false), "../b");
  });
});

describe("pathCandidates", () => {
  const windows = { cwd: "C:\\code\\keel\\src", root: "C:\\code\\keel", windows: true };

  it("looks in the shell's folder, then the project's", () => {
    assert.deepEqual(pathCandidates("lib/a.ts", windows), [
      "C:\\code\\keel\\src\\lib\\a.ts",
      "C:\\code\\keel\\lib\\a.ts",
    ]);
    assert.deepEqual(pathCandidates("a.ts", { ...windows, cwd: "C:\\code\\keel" }), [
      "C:\\code\\keel\\a.ts",
    ]);
    assert.deepEqual(pathCandidates("a.ts", { cwd: null, root: null, windows: true }), []);
  });

  it("takes absolute paths as they are", () => {
    assert.deepEqual(pathCandidates("D:/x/y.ts", windows), ["D:\\x\\y.ts"]);
    assert.deepEqual(pathCandidates("~/x.md", windows), ["~\\x.md"]);
    assert.deepEqual(pathCandidates("/home/dev/x.ts", { cwd: "/home/dev", root: null, windows: false }), [
      "/home/dev/x.ts",
    ]);
  });

  it("maps Git Bash and WSL drives on windows, and drops other posix paths there", () => {
    assert.deepEqual(pathCandidates("/c/Users/dev/a.ts", windows), ["C:\\Users\\dev\\a.ts"]);
    assert.deepEqual(pathCandidates("/mnt/d/work/a.ts", windows), ["D:\\work\\a.ts"]);
    assert.deepEqual(pathCandidates("/usr/lib/x.so", windows), []);
    assert.deepEqual(pathCandidates("\\rooted\\x.ts", windows), []);
  });

  it("never names a share or a windows path off windows", () => {
    assert.deepEqual(pathCandidates("\\\\host\\share\\x", windows), []);
    assert.deepEqual(pathCandidates("C:\\x.ts", { cwd: "/home", root: null, windows: false }), []);
  });

  it("ignores a folder the shell reported in another system's spelling", () => {
    assert.deepEqual(pathCandidates("a.ts", { cwd: "/home/dev", root: "C:\\code", windows: true }), [
      "C:\\code\\a.ts",
    ]);
  });
});

describe("relativeTo", () => {
  it("is relative inside the folder and null outside", () => {
    assert.equal(relativeTo("C:\\code\\keel\\src\\a.ts", "C:\\code\\keel", true), "src\\a.ts");
    assert.equal(relativeTo("c:\\Code\\Keel\\src\\a.ts", "C:\\code\\keel", true), "src\\a.ts");
    assert.equal(relativeTo("C:\\code\\keel", "C:\\code\\keel", true), "");
    assert.equal(relativeTo("C:\\code\\keel-www\\a.ts", "C:\\code\\keel", true), null);
    assert.equal(relativeTo("/home/dev/x/a.ts", "/home/dev", false), "x/a.ts");
  });
});

describe("formatDroppedPaths", () => {
  it("types paths the way a prompt wants them", () => {
    const cwd = "C:\\code\\keel";
    assert.equal(formatDroppedPaths(["C:\\code\\keel\\src\\a.ts"], cwd, true), "src\\a.ts");
    assert.equal(formatDroppedPaths(["D:\\shots\\one.png"], cwd, true), "D:\\shots\\one.png");
    assert.equal(
      formatDroppedPaths(["C:\\code\\keel\\my notes.md", "C:\\code\\keel\\b.ts"], cwd, true),
      '"my notes.md" b.ts',
    );
    assert.equal(
      formatDroppedPaths(["C:\\Users\\dev\\My Pictures\\a.png"], cwd, true),
      '"C:\\Users\\dev\\My Pictures\\a.png"',
    );
    assert.equal(formatDroppedPaths(["C:\\code\\keel"], cwd, true), ".");
    assert.equal(formatDroppedPaths(["/home/dev/a.ts"], null, false), "/home/dev/a.ts");
    assert.equal(quotePath("plain"), "plain");
  });
});

describe("opensWithSystem", () => {
  it("opens text, documents, pictures and media", () => {
    for (const path of [
      "C:\\x\\notes.txt",
      "C:\\x\\README.md",
      "/x/report.PDF",
      "C:\\x\\shot.png",
      "photo.jpeg",
      "data.json",
      "config.yaml",
      "build.log",
      "table.csv",
      "clip.mp4",
    ]) {
      assert.equal(opensWithSystem(path), true, path);
    }
  });

  it("shows everything else in its folder, whatever Windows would make of it", () => {
    for (const path of [
      // What ran before.
      "C:\\x\\setup.exe", "run.BAT", "/x/deploy.sh", "C:\\x\\s.ps1", "a.lnk", "x.js", "tool.py",
      // What the old list of things that run missed.
      "help.chm", "addin.xll", "app.appinstaller", "pkg.msix", "pkg.appx", "disk.iso",
      "disk.img", "disk.vhd", "disk.vhdx", "x.settingcontent-ms", "x.library-ms",
      "x.search-ms", "x.searchconnector-ms", "dark.theme", "dark.themepack",
      // Script a browser would run, code, and names with no extension.
      "page.html", "logo.svg", "feed.xml", "a.ts", "Makefile", "exe", ".bashrc",
      // The last extension is the one that counts.
      "invoice.pdf.exe",
    ]) {
      assert.equal(opensWithSystem(path), false, path);
    }
  });

  it("opens project files in the editor, and the rest by kind", () => {
    const outside = { inProject: false, openable: true };
    assert.equal(fileOpening("C:\\code\\keel\\setup.exe", { inProject: true, openable: false }), "editor");
    assert.equal(fileOpening("C:\\Users\\dev\\notes.md", outside), "open");
    assert.equal(fileOpening("C:\\Users\\dev\\Downloads\\help.chm", outside), "reveal");
  });

  it("offers nothing the opener may not touch", () => {
    // Another drive, Program Files: underlined, then only "not allowed".
    const unreachable = { inProject: false, openable: false };
    assert.equal(fileOpening("D:\\data\\notes.md", unreachable), null);
    assert.equal(fileOpening("C:\\Program Files\\Tool\\README.txt", unreachable), null);
  });
});

describe("projectHolding", () => {
  const projects = [
    { id: "a", path: "C:\\code\\a" },
    { id: "b", path: "C:\\code\\b" },
    { id: "nested", path: "C:\\code\\a\\packages\\ui" },
  ];

  it("finds the open project a file is in, the pane's own first", () => {
    assert.deepEqual(projectHolding(["C:\\code\\b\\src\\x.ts"], projects, "a", true), {
      project: projects[1],
      path: "C:\\code\\b\\src\\x.ts",
      rel: "src\\x.ts",
    });
    const nested = "C:\\code\\a\\packages\\ui\\button.tsx";
    assert.equal(projectHolding([nested], projects, "nested", true)?.project.id, "nested");
    assert.equal(projectHolding([nested], projects, "a", true)?.project.id, "a");
  });

  it("tries each spelling, and is null outside every project", () => {
    const found = projectHolding(["D:\\real\\x.ts", "C:\\code\\a\\x.ts"], projects, "a", true);
    assert.equal(found?.path, "C:\\code\\a\\x.ts");
    assert.equal(projectHolding(["C:\\Users\\dev\\notes.md"], projects, "a", true), null);
    // A project's own folder is not a file in it.
    assert.equal(projectHolding(["C:\\code\\a"], projects, "a", true), null);
  });
});

describe("uriTarget", () => {
  it("opens the web and local files, and nothing else", () => {
    assert.deepEqual(uriTarget("https://example.com/a?b=c"), {
      kind: "web",
      url: "https://example.com/a?b=c",
    });
    assert.deepEqual(uriTarget("file:///C:/code/a.ts#L12"), {
      kind: "file",
      path: "C:\\code\\a.ts",
      line: 12,
    });
    assert.deepEqual(uriTarget("file:///home/dev/a%20b.ts"), { kind: "file", path: "/home/dev/a b.ts" });
    for (const uri of ["javascript:alert(1)", "mailto:a@b.c", "vscode://file/x", "ftp://x/y", "data:text/html,x"]) {
      assert.equal(uriTarget(uri), null, uri);
    }
  });
});

describe("isLinkGesture", () => {
  it("wants Ctrl or Cmd", () => {
    assert.equal(isLinkGesture({ ctrlKey: true, metaKey: false }), true);
    assert.equal(isLinkGesture({ ctrlKey: false, metaKey: true }), true);
    assert.equal(isLinkGesture({ ctrlKey: false, metaKey: false }), false);
  });

  it("takes a plain click when the preferences say so, but not one ending a selection", () => {
    const plain = { ctrlKey: false, metaKey: false };
    assert.equal(isLinkGesture(plain, "click"), true);
    assert.equal(isLinkGesture(plain, "click", true), false);
    assert.equal(isLinkGesture({ ctrlKey: true, metaKey: false }, "click", true), true);
    assert.equal(isLinkGesture(plain, "ctrl"), false);
  });
});

describe("pathsInSelection", () => {
  it("takes a selected path with spaces whole", () => {
    const found = pathsInSelection("  C:\\Program Files\\App\\log.txt:3 ");
    assert.ok(found.some((match) => match.path === "C:\\Program Files\\App\\log.txt" && match.line === 3));
  });

  it("finds a path in a selected phrase", () => {
    assert.ok(pathsInSelection("error in src/a.ts:4").some((match) => match.path === "src/a.ts"));
  });

  it("refuses selections across lines or of nothing", () => {
    assert.deepEqual(pathsInSelection("src/a.ts\nsrc/b.ts"), []);
    assert.deepEqual(pathsInSelection("   "), []);
  });
});

describe("isImageFile", () => {
  it("takes the images agents read", () => {
    assert.equal(isImageFile({ type: "image/png", name: "image.png" }), true);
    assert.equal(isImageFile({ type: "image/webp", name: "x" }), true);
    assert.equal(isImageFile({ type: "", name: "shot.JPG" }), true);
    assert.equal(isImageFile({ type: "image/svg+xml", name: "a.svg" }), false);
    assert.equal(isImageFile({ type: "application/pdf", name: "a.png" }), false);
    assert.equal(isImageFile({ type: "", name: "notes.txt" }), false);
  });
});

describe("createProber", () => {
  function setup(answer: (path: string) => string | null) {
    let now = 0;
    const asked: string[][] = [];
    const prober = createProber<string>(
      async (paths) => {
        asked.push(paths);
        return paths.map(answer);
      },
      { now: () => now, hitMs: 100, missMs: 10, batch: 2, key: (path) => path.toLowerCase() },
    );
    return { prober, asked, advance: (ms: number) => (now += ms) };
  }

  it("asks once and remembers", async () => {
    const { prober, asked } = setup((path) => (path.startsWith("yes") ? path : null));
    const first = await prober(["yes1", "no1", "yes1"]);
    assert.equal(first.get("yes1"), "yes1");
    assert.equal(first.get("no1"), null);
    await prober(["YES1"]);
    assert.deepEqual(asked, [["yes1", "no1"]]);
  });

  it("forgets a miss sooner than a hit", async () => {
    const { prober, asked, advance } = setup((path) => (path === "hit" ? path : null));
    await prober(["hit", "miss"]);
    advance(20);
    await prober(["hit", "miss"]);
    advance(100);
    await prober(["hit"]);
    assert.deepEqual(asked, [["hit", "miss"], ["miss"], ["hit"]]);
  });

  it("shares a question already on its way, and batches", async () => {
    const { prober, asked } = setup((path) => path);
    const [a, b] = await Promise.all([prober(["a", "b", "c"]), prober(["c", "a"])]);
    assert.equal(a.get("c"), "c");
    assert.equal(b.get("a"), "a");
    assert.deepEqual(asked, [["a", "b"], ["c"]]);
  });

  it("treats a failed question as a miss", async () => {
    const prober = createProber<string>(async () => {
      throw new Error("host gone");
    });
    assert.equal((await prober(["x"])).get("x"), null);
  });
});
