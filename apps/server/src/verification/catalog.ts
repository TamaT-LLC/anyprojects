import { readdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  type FormalVerificationCatalog,
  isHidden,
  type VerificationItem,
  type VerificationTarget,
} from "@anyprojects/contracts";
import { openVerifiedFile } from "../media/verified-open.js";
import type { OrchestratorState } from "../orchestrator/state-machine.js";

const configs = [
  ".depgraph.toml",
  "biome.json",
  "biome.jsonc",
  "apps/web/.oxlintrc.json",
  ".oxlintrc.json",
];
const safeName = (name: string) =>
  /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(name) && !name.includes("..");
function allowed(path: string) {
  if (configs.includes(path)) return true;
  const [base, layer, ...parts] = path.split("/");
  if (base !== "verification" || !parts.length || !parts.every(safeName)) return false;
  switch (layer) {
    case "tla":
      return /\.(md|mmd|tla|cfg|mjs)$/.test(path);
    case "lean":
      return /\.(md|mmd|lean|mjs)$/.test(path) || parts.at(-1) === "lean-toolchain";
    case "bombadil":
      return /\.(md|ts|json|mjs)$/.test(path);
    case "feature-map":
      return path.endsWith(".md");
    default:
      return false;
  }
}

export async function verificationRoot(
  state: Pick<OrchestratorState, "projects" | "repositories" | "threads" | "worktrees">,
  projectId: string,
  target: VerificationTarget,
) {
  const project = state.projects[projectId];
  if (!project || project.id !== projectId || isHidden(project)) return null;
  const repo = Object.values(state.repositories).find(
    (r) =>
      r.kind !== "reference" &&
      r.projectId === projectId &&
      (target.repoId === undefined ? r.isPrimary : r.id === target.repoId),
  );
  if (!repo) return null;
  const id = target.threadId;
  if (id === undefined) return { root: repo.rootPath, repoId: repo.id };
  const thread = state.threads[id],
    tree = state.worktrees[id];
  if (
    thread?.projectId !== projectId ||
    thread.role !== "worker" ||
    isHidden(thread) ||
    thread.repoId !== repo.id ||
    tree?.threadId !== id ||
    tree.repoId !== repo.id ||
    basename(dirname(tree.worktreePath)) !== projectId ||
    basename(tree.worktreePath) !== id
  )
    return null;
  // 管理基点より上の別名（macOS の /var など）だけを解決し、プロジェクトと Worker 自体のリンクは拒否する。
  const base = await realpath(dirname(dirname(tree.worktreePath))).catch(() => null);
  if (!base) return null;
  const root = join(base, projectId, id);
  if ((await realpath(tree.worktreePath).catch(() => null)) !== root) return null;
  return { root, repoId: repo.id, threadId: id };
}

export async function readArtifact(
  root: string,
  path: string,
  metadataOnly = false,
): Promise<string | null> {
  if (!allowed(path)) return null;
  const opened = await openVerifiedFile({
    rootDir: root,
    relativePath: path,
    maxBytes: 512 * 1024,
    minBytes: 0,
    requireCanonicalRoot: true,
  });
  if (!opened.ok) return null;
  try {
    if (metadataOnly) return "";
    const bytes = Buffer.alloc(opened.stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await opened.handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    return bytes.toString("utf8");
  } finally {
    await opened.handle.close();
  }
}

async function names(root: string, path: string, dirs = false) {
  const dir = join(root, path);
  if ((await realpath(dir).catch(() => null)) !== dir) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => safeName(e.name) && (dirs ? e.isDirectory() : e.isFile()))
    .map((e) => e.name)
    .sort()
    .slice(0, 100);
}
function title(text: string) {
  return (text.match(/^---\r?\ntitle: "([^"\n]+)"/)?.[1] ?? text.match(/^# (.+)$/m)?.[1])?.slice(
    0,
    200,
  );
}
export async function scanCatalog({
  root,
  repoId,
  threadId,
}: {
  root: string;
  repoId: string;
  threadId?: string;
}): Promise<FormalVerificationCatalog> {
  const boundaries: VerificationItem[] = [],
    tla: VerificationItem[] = [],
    lean: VerificationItem[] = [],
    ui: VerificationItem[] = [];
  const read = (path: string) => readArtifact(root, path);
  const exists = async (path: string) => (await readArtifact(root, path, true)) !== null;
  for (const path of configs) {
    const text = await read(path);
    if (text !== null)
      boundaries.push({
        id: path,
        title: path,
        sourcePath: path,
        ...(path === ".depgraph.toml"
          ? { ruleCount: text.match(/^\[\[policy\.rules\]\]/gm)?.length ?? 0 }
          : {}),
      });
  }
  for (const id of await names(root, "verification/tla", true)) {
    const dir = `verification/tla/${id}`,
      chartPath = `${dir}/out/chart.mmd`,
      reportPath = `${dir}/out/report.md`;
    const chart = await read(chartPath),
      report = await read(reportPath);
    const files = await names(root, dir);
    const spec = files.find((f) => f.endsWith(".tla")),
      cfg = files.find((f) => f.endsWith(".cfg"));
    const specPath = `${dir}/${spec}`,
      cfgPath = `${dir}/${cfg}`;
    const hasSpec = spec && (await exists(specPath)),
      hasCfg = cfg && (await exists(cfgPath));
    if (!chart && !report && !hasSpec && !hasCfg) continue;
    const counts = report?.match(/reached (\d+) states and (\d+) steps/);
    tla.push({
      id,
      title: title(chart ?? "") ?? title(report ?? "") ?? id,
      ...(chart && { chartPath }),
      ...(report && { reportPath }),
      ...(hasSpec && { specPath }),
      ...(hasCfg && { cfgPath }),
      ...(counts && { states: Number(counts[1]), steps: Number(counts[2]) }),
      invariants:
        report
          ?.match(/## Rules that hold\r?\n([^\n]+)/)?.[1]
          ?.slice(0, 2048)
          .split(/,\s*/) ?? [],
    });
  }
  const sources = new Set<string>();
  for (const file of await names(root, "verification/lean"))
    if (file.endsWith(".lean") && (await exists(`verification/lean/${file}`))) sources.add(file);
  for (const id of await names(root, "verification/lean/out", true)) {
    const dir = `verification/lean/out/${id}/`,
      proofChartPath = `${dir}proof.mmd`,
      lemmasChartPath = `${dir}lemmas.mmd`,
      reportPath = `${dir}report.md`;
    const proof = await read(proofChartPath),
      lemmas = await read(lemmasChartPath),
      report = (await read(reportPath)) ?? "";
    if (!proof && !lemmas && !report) continue;
    const file = report.match(/^File: `([^`]+)`/m)?.[1] ?? `${id}.lean`;
    lean.push({
      id,
      title: title(proof ?? "") ?? title(lemmas ?? "") ?? title(report) ?? id,
      ...(proof && { proofChartPath }),
      ...(lemmas && { lemmasChartPath }),
      ...(report && { reportPath }),
      ...(sources.has(file) && { sourcePath: `verification/lean/${file}` }),
      clean: report.includes("Clean. Closed proof"),
      axioms: Array.from(
        (report.split("## Axioms")[1]?.split("##")[0] ?? "")
          .slice(0, 2048)
          .matchAll(/^- `([^`]+)`/gm),
        (m) => m[1] ?? "",
      ),
      lemmaCount: Number(report.match(/Lemmas: (\d+)/)?.[1] ?? 0),
      proofBlockCount: Number(report.match(/Proof blocks: (\d+)/)?.[1] ?? 0),
    });
  }
  for (const file of sources) {
    const sourcePath = `verification/lean/${file}`;
    if (!lean.some((m) => m.sourcePath === sourcePath))
      lean.push({ id: file, title: file, sourcePath });
  }
  for (const path of [
    "verification/bombadil/web.spec.ts",
    "verification/bombadil/README.md",
    ...(await names(root, "verification/feature-map"))
      .filter((f) => f.endsWith(".md") && !f.endsWith(".ja.md"))
      .map((f) => `verification/feature-map/${f}`),
  ]) {
    const text = await read(path);
    if (text === null) continue;
    const reportJaPath = path.startsWith("verification/feature-map/")
      ? path.replace("feature-map/", "feature-map/ja/")
      : "verification/bombadil/README.ja.md";
    const japanese = path.endsWith(".md") ? await read(reportJaPath) : null;
    ui.push({
      ...(japanese && { reportJaPath, titleJa: title(japanese) ?? title(text) ?? path }),
      id: path,
      title: title(text) ?? path,
      ...(path.endsWith(".md")
        ? { reportPath: path }
        : {
            sourcePath: path,
            properties: Array.from(text.matchAll(/^export const (\w+)/gm), (m) => m[1] ?? "").slice(
              0,
              100,
            ),
          }),
    });
  }
  return {
    repoId,
    ...(threadId ? { threadId, source: "worker" as const } : { source: "main" as const }),
    hasHarness: !!(boundaries.length || tla.length || lean.length || ui.length),
    boundaries,
    tla,
    lean,
    ui,
  };
}
