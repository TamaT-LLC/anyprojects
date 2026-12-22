import type {
  ProjectRepository,
  PullRequestInfo,
  ThreadWorktreeInfo,
} from "@anyprojects/contracts";
import { isUnsafeWindowsPath, normalizeDrivePath } from "@anyprojects/contracts";

export interface LocalFileReference {
  readonly path: string;
  readonly line: string;
}

export interface FilePreviewTarget extends LocalFileReference {
  readonly githubUrl: string | null;
}

export function parseLocalFileReference(href: string): LocalFileReference | null {
  const match = /^file:\/\/(\/[^?#]+)(?:#([^?]*))?$/i.exec(href);
  if (!match?.[1] || /%(?:2f|5c)/i.test(match[1])) return null;
  let path: string;
  try {
    path = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (
    [...path].some((ch) => {
      const code = ch.charCodeAt(0);
      return (
        code < 32 ||
        code === 127 ||
        ch === "\\" ||
        (ch.length === 1 && code >= 0xd800 && code <= 0xdfff)
      );
    })
  )
    return null;
  if (
    path
      .slice(1)
      .split("/")
      .some((segment) => !segment || segment === "." || segment === "..")
  ) {
    return null;
  }
  if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
  // 接続先とブラウザーの OS は異なるため、パスの形式で判定する。
  if (isUnsafeWindowsPath(path, false)) return null;
  const fragment = match[2] ?? "";
  return { path, line: /^L[1-9]\d*(?:-L[1-9]\d*)?$/.test(fragment) ? fragment : "" };
}

function githubRepositoryFromPr(prUrl: string): string | null {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/[1-9]\d*\/?$/i.exec(prUrl);
  if (
    !match?.[1] ||
    !match[2] ||
    [match[1], match[2]].some((part) => part === "." || part === "..")
  ) {
    return null;
  }
  return `${match[1]}/${match[2]}`;
}

/** Map only a known project root with an unambiguous GitHub PR association; never open a host file. */
export function createGithubFileResolver(
  repositories: readonly ProjectRepository[],
  pulls: readonly PullRequestInfo[],
  worktree?: ThreadWorktreeInfo | undefined,
): (file: LocalFileReference) => string | null {
  const roots = repositories.flatMap((repo) => {
    const slugs = new Set(
      pulls
        .filter((pr) => pr.repoId === repo.id)
        .map((pr) => githubRepositoryFromPr(pr.prUrl)?.toLowerCase())
        .filter((slug): slug is string => slug !== undefined),
    );
    const slug = slugs.size === 1 ? [...slugs][0] : undefined;
    const paths =
      worktree?.repoId === repo.id ? [worktree.worktreePath, repo.rootPath] : [repo.rootPath];
    return paths.flatMap((root) => {
      if (isUnsafeWindowsPath(root, false)) return [];
      const normalized = normalizeDrivePath(root).replace(/\/+$/, "");
      return normalized.startsWith("/") || /^[A-Z]:\//.test(`${normalized}/`)
        ? [{ prefix: `${normalized}/`, slug }]
        : [];
    });
  });
  roots.sort((a, b) => b.prefix.length - a.prefix.length);
  return (file) => {
    if (isUnsafeWindowsPath(file.path, false)) return null;
    const path = normalizeDrivePath(file.path);
    const hit = roots.find((root) => path.startsWith(root.prefix));
    if (!hit?.slug || roots.some((root) => root.prefix === hit.prefix && root.slug !== hit.slug)) {
      return null;
    }
    const relative = path.slice(hit.prefix.length);
    if (!relative) return null;
    // GitHub's HEAD shortcut shows its default branch, not the local checkout.
    const encoded = relative.split("/").map(encodeURIComponent).join("/");
    return (
      "https://github.com/" +
      hit.slug +
      "/blob/HEAD/" +
      encoded +
      (file.line ? `#${file.line}` : "")
    );
  };
}
