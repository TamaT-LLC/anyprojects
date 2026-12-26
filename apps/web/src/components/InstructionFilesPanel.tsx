import {
  ALL_ENGINE_IDS,
  findClaudeOverride,
  type InstructionFile,
  type InstructionSource,
  type ProjectRepository,
  type RepositoryInstructions,
  resolveInstructionSupport,
} from "@anyprojects/contracts";
import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { ENGINE_META, ProviderIcon } from "./EngineBadge.js";
import { repositoryName } from "./RepositoryControls.js";
import { Badge, Button, Card, Notice } from "./ui/index.js";

export type RequestProjectInstructions = (
  projectId: string,
) => Promise<readonly RepositoryInstructions[] | null>;

const NO_FILES: readonly InstructionFile[] = [];
const VISIBLE_SKILLS = 8;

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function EngineCoverage(props: {
  readonly source: InstructionSource;
  readonly files?: readonly InstructionFile[];
}) {
  return (
    <ul class="ap-engine-coverage">
      <For each={ALL_ENGINE_IDS}>
        {(engine) => {
          const support = () =>
            resolveInstructionSupport(props.source, engine, props.files ?? NO_FILES);
          const label = () => {
            const name = ENGINE_META[engine].label;
            switch (support()) {
              case "native":
                return tr("{p0} reads this", { p0: name });
              case "conditional": {
                const override =
                  props.source === "AGENTS.md" && engine === "claude"
                    ? findClaudeOverride(props.files ?? NO_FILES)
                    : null;
                if (!override)
                  return tr("{p0} may read this. The link wasn't checked.", { p0: name });
                return override.byteSize === null
                  ? tr("{p0} may read {p1} instead of this file. The link wasn't checked.", {
                      p0: name,
                      p1: override.path,
                    })
                  : tr("{p0} reads {p1} instead of this file", { p0: name, p1: override.path });
              }
              case "none":
                return tr("{p0} does not read this automatically", { p0: name });
            }
          };
          return (
            <li data-engine={engine} data-support={support()} title={label()}>
              <Badge
                class="items-center gap-1"
                tone={
                  support() === "native"
                    ? "success"
                    : support() === "conditional"
                      ? "privileged"
                      : "neutral"
                }
              >
                <ProviderIcon engine={engine} size={13} />
                <span aria-hidden="true">
                  {ENGINE_META[engine].shortLabel}{" "}
                  {support() === "native" ? "✓" : support() === "conditional" ? "△" : "–"}
                </span>
                <span class="sr-only">{label()}</span>
              </Badge>
            </li>
          );
        }}
      </For>
    </ul>
  );
}

/** バッジだけでは誤解しやすい条件を、タッチ操作でも読めるよう本文で示す。 */
function SourceNote(props: {
  readonly source: InstructionSource;
  readonly files: readonly InstructionFile[];
}) {
  const note = () => {
    switch (props.source) {
      case "AGENTS.md": {
        const override = findClaudeOverride(props.files);
        if (!override)
          return tr(
            "Claude Code stops reading this if you add CLAUDE.md, .claude/CLAUDE.md or CLAUDE.local.md.",
          );
        return override.byteSize === null
          ? tr(
              "{p0} is a link that wasn't checked. Claude Code may skip AGENTS.md because of it.",
              {
                p0: override.path,
              },
            )
          : tr("Claude Code skips AGENTS.md because this repository has {p0}.", {
              p0: override.path,
            });
      }
      case ".gemini/GEMINI.md":
      case ".gemini/skills":
        return tr(
          "Antigravity reads .gemini only in your home folder. In a repository, use GEMINI.md or .agents/skills.",
        );
      default:
        return null;
    }
  };
  return <Show when={note()}>{(text) => <p class="ap-instruction-note">{text()}</p>}</Show>;
}

function RepositoryInstructionList(props: {
  readonly item: RepositoryInstructions;
  readonly name: string;
}) {
  return (
    <article data-instruction-repo={props.item.repoId}>
      <h4>{props.name}</h4>
      <Show
        when={props.item.available}
        fallback={<p>{tr("This folder couldn't be checked. Check its location, then refresh.")}</p>}
      >
        <Show
          when={props.item.files.length > 0 || props.item.skills.length > 0}
          fallback={<p>{tr("No instruction files or Skills found.")}</p>}
        >
          <ul class="ap-instruction-list grid gap-2.5">
            <For each={props.item.files}>
              {(file) => (
                <li data-instruction-file={file.path}>
                  <div>
                    <code>{file.path}</code>
                    <span>
                      {file.byteSize === null
                        ? tr("Link · contents not checked")
                        : file.byteSize === 0
                          ? tr("Empty")
                          : formatBytes(file.byteSize)}
                    </span>
                  </div>
                  <EngineCoverage source={file.path} files={props.item.files} />
                  <SourceNote source={file.path} files={props.item.files} />
                </li>
              )}
            </For>
            <For each={props.item.skills}>
              {(group) => (
                <li data-skill-root={group.root}>
                  <div>
                    <code>{group.root}</code>
                    <span>
                      {tr(group.names.length === 1 ? "{count} Skill" : "{count} Skills", {
                        count: group.names.length,
                      })}
                    </span>
                  </div>
                  <p class="ap-skill-names">
                    {group.names.slice(0, VISIBLE_SKILLS).join(", ")}
                    <Show when={group.names.length > VISIBLE_SKILLS}>
                      {" "}
                      {tr("+{count} more", { count: group.names.length - VISIBLE_SKILLS })}
                    </Show>
                  </p>
                  <EngineCoverage source={group.root} files={props.item.files} />
                  <SourceNote source={group.root} files={props.item.files} />
                </li>
              )}
            </For>
          </ul>
          <Show when={props.item.skillsTruncated}>
            <p>{tr("Only some Skills are listed because this repository has many.")}</p>
          </Show>
        </Show>
      </Show>
    </article>
  );
}

export function InstructionFilesPanel(props: {
  readonly projectId: string;
  readonly repositories: readonly ProjectRepository[];
  readonly isConnected: boolean;
  readonly request: RequestProjectInstructions;
}) {
  const [open, setOpen] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [results, setResults] = createSignal<readonly RepositoryInstructions[]>();
  let generation = 0;
  let checked = false;
  onCleanup(() => {
    generation += 1;
  });

  async function load() {
    const current = ++generation;
    setLoading(true);
    setFailed(false);
    const next = await props.request(props.projectId);
    if (current !== generation) return;
    setLoading(false);
    setFailed(next === null);
    if (!next) return;
    checked = true;
    setResults(next);
  }
  // 応答待ちの走査を捨て、次に表示できるときに確認し直す。
  function invalidate() {
    generation += 1;
    checked = false;
    setLoading(false);
    setFailed(false);
  }

  const target = () =>
    JSON.stringify([props.projectId, props.repositories.map((repo) => [repo.id, repo.rootPath])]);
  createEffect(
    on(target, () => {
      invalidate();
      setResults(undefined);
    }),
  );
  // 閉じている間は走査しない。
  createEffect(
    on([open, () => props.isConnected, target], ([isOpen, connected]) => {
      if (!connected) invalidate();
      else if (isOpen && !checked) void load();
    }),
  );

  const nameOf = (repoId: string) => {
    const repo = props.repositories.find((item) => item.id === repoId);
    return repo ? repositoryName(repo, props.repositories) : tr("Disconnected repository");
  };

  return (
    <Card padding="sm">
      <details
        class="ap-instructions"
        data-instruction-files
        onToggle={(ev) => setOpen(ev.currentTarget.open)}
      >
        <summary>{tr("Instruction Files & Skills")}</summary>
        <div class="grid gap-3 pt-2.5" aria-busy={loading()}>
          <div class="ap-instructions-tip">
            <p>
              {tr(
                "Rules saved in Shared Context reach all 4 engines. Files in a repository may reach only some of them.",
              )}
            </p>
            <EngineCoverage source="sharedContext" />
          </div>
          <Show
            when={props.repositories.length > 0}
            fallback={<p>{tr("Connect a repository or folder to check its files.")}</p>}
          >
            <Show when={!props.isConnected}>
              <Notice>{tr("Offline. Files are checked again after you reconnect.")}</Notice>
            </Show>
            <Show when={failed()}>
              <Notice tone="danger">{tr("Couldn't check the files. Refresh to try again.")}</Notice>
            </Show>
            <Show when={loading() && !results()}>
              <Notice>{tr("Checking files…")}</Notice>
            </Show>
            <For each={results()}>
              {(item) => <RepositoryInstructionList item={item} name={nameOf(item.repoId)} />}
            </For>
            <div class="flex items-end justify-between gap-3">
              <p>
                {tr(
                  "✓ reads · △ may skip because of CLAUDE.md or a link · – not automatic. Based on default settings.",
                )}
              </p>
              <Button
                class="shrink-0 whitespace-nowrap"
                data-refresh-instructions
                disabled={!props.isConnected || loading()}
                onClick={() => void load()}
              >
                {loading() ? tr("Checking files…") : tr("Refresh")}
              </Button>
            </div>
          </Show>
        </div>
      </details>
    </Card>
  );
}
