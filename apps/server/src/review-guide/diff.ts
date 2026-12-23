import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type {
  ReviewGuideFile,
  ReviewGuideOutline,
  ReviewGuideRevision,
} from "@anyprojects/contracts";
import {
  createIsolatedGitEnv,
  type RepoSemaphorePool,
  resolvePhysicalRepoLockKey,
} from "../git/checkpoint.js";
import { execGit } from "../git/git-command.js";
import { parseGitHubRepoTarget } from "../git/pr.js";
import { resolveHostCommand } from "../runtime/windows-tools.js";
import { GuideFailure } from "./failure.js";
import type { GuideKey } from "./store.js";

export interface Target extends GuideKey {
  root: string;
}
export interface Snapshot {
  outline: ReviewGuideOutline;
  title: string;
  body: string;
}
const fields = "number,url,title,body,baseRefName,baseRefOid,headRefOid,changedFiles";
const run = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
const fetchArgs = [
  "fetch",
  "--atomic",
  "--no-tags",
  "--no-write-fetch-head",
  "--no-recurse-submodules",
  "--refmap=",
  "origin",
];
const flags = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-relative",
  "--ignore-submodules=none",
  "--submodule=short",
];
function unavailable(): never {
  throw new GuideFailure("diff_unavailable");
}

export function prIdentity(url: string) {
  const match = /^https:\/\/([a-z0-9.-]+)\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)$/i.exec(
    url,
  );
  if (!match || !Number.isSafeInteger(Number(match[3]))) return null;
  return { repoSlug: `${match[1]}/${match[2]}`.toLowerCase(), number: Number(match[3]) };
}
function options(t: Target, signal: AbortSignal) {
  signal.throwIfAborted();
  return {
    cwd: t.root,
    signal,
    timeout: 60000,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...createIsolatedGitEnv(),
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
    },
  };
}
async function git(t: Target, signal: AbortSignal, ...args: string[]) {
  return (await execGit(args, options(t, signal))).stdout;
}
export async function matchesRemote(t: Target, signal: AbortSignal) {
  const remote = await git(t, signal, "remote", "get-url", "origin");
  return parseGitHubRepoTarget(remote)?.repoSpecifier === t.repoSlug;
}
export function parseFiles(names: string, stats: string): ReviewGuideFile[] {
  const tokens = names.split("\0"),
    counts = stats.split("\0");
  const files: ReviewGuideFile[] = [];
  const seen = new Set<string>();
  let i = 0,
    j = 0;
  while (i < tokens.length - 1) {
    const status = tokens[i++] ?? "";
    const kind = status.startsWith("R")
      ? "renamed"
      : status === "A"
        ? "added"
        : status === "D"
          ? "deleted"
          : status === "M"
            ? "modified"
            : status === "T"
              ? "type_changed"
              : unavailable();
    const oldPath = kind === "renamed" ? tokens[i++] : undefined;
    const path = tokens[i++];
    if (!path || seen.has(path) || path.includes("\ufffd")) unavailable();
    seen.add(path);
    const count = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(counts[j++] ?? "");
    if (!count) unavailable();
    if (kind === "renamed") {
      if (!oldPath || count[3] !== "" || counts[j++] !== oldPath || counts[j++] !== path)
        unavailable();
    } else if (count[3] !== path) unavailable();
    const binary = count[1] === "-";
    files.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      kind,
      additions: binary ? 0 : Number(count[1]),
      deletions: binary ? 0 : Number(count[2]),
      binary,
    });
  }
  if (tokens[i] !== "" || j !== counts.length - 1 || counts[j] !== "") unavailable();
  return files;
}
export async function listFiles(t: Target, rev: ReviewGuideRevision, signal: AbortSignal) {
  const range = `${rev.mergeBaseSha}..${rev.headSha}`;
  const listFlags = [...flags, "--find-renames"];
  const names = await git(t, signal, ...listFlags, "--name-status", "-z", range, "--");
  const counts = await git(t, signal, ...listFlags, "--numstat", "-z", range, "--");
  return parseFiles(names, counts);
}

function namespace(t: Target) {
  return (
    "refs/anyprojects/review-guides/" +
    createHash("sha256").update(t.repoSlug).digest("hex") +
    "/" +
    t.number
  );
}
async function metadata(t: Target, signal: AbortSignal) {
  const { stdout } = await run(
    resolveHostCommand("gh"),
    ["pr", "view", t.prUrl, "--json", fields],
    { ...options(t, signal), encoding: "utf8", windowsHide: true },
  );
  const pr = JSON.parse(stdout);
  if (
    pr.number !== t.number ||
    typeof pr.url !== "string" ||
    pr.url.toLowerCase() !== t.prUrl.toLowerCase() ||
    typeof pr.baseRefOid !== "string" ||
    typeof pr.headRefOid !== "string" ||
    !Number.isSafeInteger(pr.changedFiles) ||
    pr.changedFiles < 0 ||
    !sha.test(pr.baseRefOid) ||
    !sha.test(pr.headRefOid) ||
    typeof pr.baseRefName !== "string" ||
    typeof pr.title !== "string" ||
    typeof pr.body !== "string"
  )
    unavailable();
  return {
    title: pr.title as string,
    body: pr.body as string,
    baseRefName: pr.baseRefName as string,
    baseSha: pr.baseRefOid as string,
    headSha: pr.headRefOid as string,
    count: pr.changedFiles as number,
  };
}

export async function snapshot(
  t: Target,
  pool: RepoSemaphorePool,
  signal: AbortSignal,
  freshnessOnly = false,
): Promise<Snapshot> {
  const lock = await resolvePhysicalRepoLockKey(t.root, t.repoId, { signal });
  const ns = namespace(t);
  if (!(await matchesRemote(t, signal))) unavailable();
  for (let attempt = 0; attempt < 2; attempt++) {
    const pr = await metadata(t, signal);
    const { baseSha, headSha, baseRefName } = pr;
    const rev = await pool.runExclusive(
      lock,
      async () => {
        if (!(await matchesRemote(t, signal))) unavailable();
        const branch = `refs/heads/${baseRefName}`;
        await git(t, signal, "check-ref-format", branch);
        await git(
          t,
          signal,
          ...fetchArgs,
          `+${branch}:${ns}/base`,
          `+refs/pull/${t.number}/head:${ns}/head`,
        );
        const actual = (await git(t, signal, "rev-parse", "--verify", `${ns}/head`)).trim();
        const base = (await git(t, signal, "rev-parse", "--verify", `${ns}/base`)).trim();
        if (actual !== headSha) return null;
        // 先端は履歴の確認だけに使う。マージ後の先端には PR head 自体が含まれ得る。
        try {
          await git(t, signal, "cat-file", "-e", `${baseSha}^{commit}`);
        } catch (error) {
          if (
            !(error instanceof Error && "code" in error && (error.code === 1 || error.code === 128))
          )
            throw error;
          await git(t, signal, ...fetchArgs, `+${baseSha}:${ns}/candidate-base`);
          await git(t, signal, "cat-file", "-e", `${baseSha}^{commit}`);
        }
        try {
          await git(t, signal, "merge-base", "--is-ancestor", baseSha, base);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === 1) return null;
          throw error;
        }
        const mergeBaseSha = (await git(t, signal, "merge-base", baseSha, actual)).trim();
        if (!sha.test(mergeBaseSha)) unavailable();
        return { baseSha, headSha, baseRefName, mergeBaseSha };
      },
      signal,
    );
    if (!rev) continue;
    const confirmed = freshnessOnly ? pr : await metadata(t, signal);
    if (
      confirmed.baseSha !== baseSha ||
      confirmed.headSha !== headSha ||
      confirmed.baseRefName !== baseRefName
    )
      continue;
    const files = await listFiles(t, rev, signal);
    // 再起動後も未生成・非対応の PR を一覧表示できるよう、照合済みの ref だけを公開する。
    await pool.runExclusive(
      lock,
      async () => {
        const prefix = `${ns}/verified/`;
        const name = `${prefix}${baseSha}/${confirmed.count}/${baseRefName}`;
        const previous = await git(t, signal, "for-each-ref", "--format=%(refname)", prefix);
        // ref 名に含めた SHA だけでは GC の到達点にならない。
        await git(t, signal, "update-ref", "--no-deref", `${ns}/verified-base`, baseSha);
        await git(t, signal, "update-ref", "--no-deref", name, headSha);
        for (const ref of previous.split("\n")) {
          if (ref.startsWith(prefix) && ref !== name)
            await git(t, signal, "update-ref", "--no-deref", "-d", ref);
        }
      },
      signal,
    );
    return {
      outline: { ...rev, files, countMismatch: files.length !== confirmed.count },
      title: confirmed.title,
      body: confirmed.body,
    };
  }
  return unavailable();
}

export async function localOutline(
  t: Target,
  signal: AbortSignal,
): Promise<ReviewGuideOutline | null> {
  const prefix = `${namespace(t)}/verified/`;
  const record = (
    await git(t, signal, "for-each-ref", "--format=%(objectname) %(refname)", prefix)
  ).trim();
  const [headSha, ref] = record.split(" ");
  if (!headSha || !sha.test(headSha) || !ref?.startsWith(prefix) || record.includes("\n"))
    return null;
  const [baseSha, count, ...name] = ref.slice(prefix.length).split("/");
  if (!baseSha || !sha.test(baseSha) || !name.length) return null;
  const mergeBaseSha = (await git(t, signal, "merge-base", baseSha, headSha)).trim();
  if (!sha.test(mergeBaseSha)) return null;
  const rev = { headSha, baseSha, baseRefName: name.join("/"), mergeBaseSha };
  const files = await listFiles(t, rev, signal);
  return { ...rev, files, countMismatch: files.length !== Number(count) };
}

// 同じ Git ディレクトリと PR を使う別の登録先の ref は回収しない。
export async function pinGuide(
  t: Target,
  pool: RepoSemaphorePool,
  rev: ReviewGuideRevision,
  signal: AbortSignal,
  persist: () => boolean,
) {
  const lock = await resolvePhysicalRepoLockKey(t.root, t.repoId, { signal });
  return pool.runExclusive(
    lock,
    async () => {
      const owner = createHash("sha256")
        .update(JSON.stringify([t.projectId, t.repoId]))
        .digest("hex");
      const prefix = `${namespace(t)}/saved/${owner}/`;
      const refs = await git(
        t,
        signal,
        "for-each-ref",
        "--format=%(objectname) %(refname)",
        prefix,
      );
      const previous = new Set<string>();
      for (const line of refs.split("\n")) {
        const [oid, ref] = line.split(" ");
        if (oid && sha.test(oid) && ref === prefix + oid) previous.add(oid);
      }
      const next = new Set([rev.headSha, rev.baseSha, rev.mergeBaseSha]);
      const added: string[] = [];
      let saved = false;
      try {
        for (const oid of next) {
          signal.throwIfAborted();
          if (previous.has(oid)) continue;
          // 更新中に中断しても Git の終了を待ってからロールバックする。
          added.push(oid);
          await git(t, AbortSignal.timeout(5000), "update-ref", "--no-deref", prefix + oid, oid);
        }
        signal.throwIfAborted();
        if (!persist()) unavailable();
        saved = true;
      } finally {
        // DB の置換が確定するまでは前回成功分を残す。中断済みの signal は使わない。
        const discard = saved ? [...previous].filter((oid) => !next.has(oid)) : added;
        const cleanup = AbortSignal.timeout(5000);
        for (const oid of discard) {
          try {
            await git(t, cleanup, "update-ref", "--no-deref", "-d", prefix + oid, oid);
          } catch {
            // 個別の削除失敗で他の回収を止めず、残った ref は次の保存成功時に再度回収する。
          }
        }
      }
    },
    signal,
  );
}

export async function patchFor(
  t: Target,
  rev: ReviewGuideRevision,
  file: ReviewGuideFile,
  limit: number,
  signal: AbortSignal,
) {
  // 追加・削除では同名ディレクトリ下の逆側の変更を除外する。
  // 改名時は旧パスの再利用に影響されないように、両端の blob を直接比較する。
  const filter =
    file.kind === "added"
      ? ["--diff-filter=A"]
      : file.kind === "deleted"
        ? ["--diff-filter=D"]
        : [];
  const targets = file.oldPath
    ? [`${rev.mergeBaseSha}:${file.oldPath}`, `${rev.headSha}:${file.path}`, "--"]
    : [...filter, `${rev.mergeBaseSha}..${rev.headSha}`, "--", file.path];
  const args = [
    "-c",
    "diff.suppressBlankEmpty=false",
    "--literal-pathspecs",
    ...flags,
    "--no-renames",
    "--patch",
    "--unified=3",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    ...targets,
  ];
  let patch: string,
    truncated = false;
  try {
    patch = (await execGit(args, { ...options(t, signal), maxBuffer: limit })).stdout;
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        "code" in error &&
        error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
        "stdout" in error &&
        typeof error.stdout === "string"
      )
    )
      throw error;
    patch = error.stdout.slice(0, error.stdout.lastIndexOf("\n") + 1);
    truncated = true;
  }
  return { patch, truncated };
}
