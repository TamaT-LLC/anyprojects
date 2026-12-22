import type { ProjectRepository, PullRequestInfo } from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import { createGithubFileResolver, parseLocalFileReference } from "../src/file-references.js";

const repo: ProjectRepository = {
  id: "repo",
  projectId: "project",
  rootPath: "/Users/demo/project",
  defaultBaseBranch: "main",
  isPrimary: true,
};
const pull: PullRequestInfo = {
  threadId: "thread",
  repoId: repo.id,
  prUrl: "https://github.com/TamaT-LLC/anyprojects/pull/50",
  branchName: "topic",
  title: "example",
  createdAt: 0,
};

describe("chat file references", () => {
  it("preserves URI-decoded paths and line ranges without treating them as links", () => {
    expect(parseLocalFileReference("file:///Users/demo/project/日本%20語.ts#L3-L8")).toEqual({
      path: "/Users/demo/project/日本 語.ts",
      line: "L3-L8",
    });
    for (const href of [
      "file://host/share/f",
      "file:///repo/%2e%2e/f",
      "file:///repo/name%2fsecret",
      "file:///repo/%00",
      "file:///repo/%ZZ",
      "javascript:alert(1)",
      "data:text/html,plain",
    ]) {
      expect(parseLocalFileReference(href)).toBeNull();
    }
  });

  it("opens the default branch copy for an associated checkout or worktree", () => {
    const resolve = createGithubFileResolver([repo], [pull], {
      threadId: "thread",
      repoId: repo.id,
      worktreePath: "/work/isolated",
      branchName: "topic",
      baseBranch: "main",
      baseCommit: "deadbeef",
    });
    const path = "src/name space.ts";
    const url = "https://github.com/tamat-llc/anyprojects/blob/HEAD/src/name%20space.ts#L20";
    expect(resolve({ path: `${repo.rootPath}/${path}`, line: "L20" })).toBe(url);
    expect(resolve({ path: `/work/isolated/${path}`, line: "L20" })).toBe(url);
    expect(resolve({ path: `${repo.rootPath}-archive/${path}`, line: "" })).toBeNull();
    expect(resolve({ path: "/Users/demo/.ssh/config", line: "" })).toBeNull();
  });

  it("does not guess a repository for unlinked, nested, or ambiguous paths", () => {
    const file = { path: `${repo.rootPath}/nested/a.ts`, line: "" };
    expect(createGithubFileResolver([repo], [])(file)).toBeNull();
    expect(
      createGithubFileResolver(
        [repo],
        [{ ...pull, prUrl: "https://github.com.example/a/b/pull/4" }],
      )(file),
    ).toBeNull();
    expect(
      createGithubFileResolver(
        [repo, { ...repo, id: "nested", rootPath: `${repo.rootPath}/nested` }],
        [pull],
      )(file),
    ).toBeNull();
    expect(
      createGithubFileResolver(
        [repo],
        [pull, { ...pull, prUrl: "https://github.com/tamat-llc/other/pull/1" }],
      )(file),
    ).toBeNull();
  });
});

it("Windows の file URL とドライブ付きリポジトリを端末 OS に依存せず照合する", () => {
  const file = parseLocalFileReference("file:///C:/Users/alice/repo/src/index.ts#L10");
  expect(file).toEqual({ path: "C:/Users/alice/repo/src/index.ts", line: "L10" });
  const resolve = createGithubFileResolver(
    [{ ...repo, rootPath: "c:\\Users\\alice\\repo" }],
    [pull],
  );
  if (!file) throw new Error("missing file");
  expect(resolve(file)).toBe("https://github.com/tamat-llc/anyprojects/blob/HEAD/src/index.ts#L10");
  for (const href of [
    "file:////attacker/share",
    "file://attacker/share",
    "file:///C:/repo/.env%20",
    "file:///C:/repo/NUL.txt",
    "file:///C:/repo/.env::$DATA",
  ])
    expect(parseLocalFileReference(href)).toBeNull();
});

it("POSIX の予約されていない名前や時刻を含むファイルを参照できる", () => {
  for (const name of ["aux.ts", "2026-12-22T09:00:00.log", "end."]) {
    expect(parseLocalFileReference(`file:///repo/${name}`)?.path).toBe(`/repo/${name}`);
  }
});
