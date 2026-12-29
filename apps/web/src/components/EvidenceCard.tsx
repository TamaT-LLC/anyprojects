import type {
  MediaArtifact,
  MediaDeliveryMode,
  ReviewFinding,
  ReviewVerdictKind,
} from "@anyprojects/contracts";
import { createMemo, For, Show } from "solid-js";
import { type EvidenceStatus, shortEvidenceHash, type ThreadEvidenceState } from "../evidence.js";
import { t as tr } from "../i18n/index.js";
import type { MediaSessionManager } from "../media-session.js";
import { MediaGallery, useMediaContext } from "./MediaGallery.js";
import { Badge, type BadgeProps, Button } from "./ui/index.js";

const proofKind = "red-green";
const proofAttribute = (part: "proof" | "pill" | "repro-path") => `data-${proofKind}-${part}`;

function statusTone(status: EvidenceStatus): NonNullable<BadgeProps["tone"]> {
  switch (status) {
    case "verified_full":
      return "success";
    case "workspace_manifest_verified":
      return "accent";
    case "contract_partial":
    case "workspace_manifest_stale":
    case "stale":
    case "awaiting_approval":
      return "privileged";
    case "running":
      return "accent";
    case "failed":
    case "unmergeable":
      return "danger";
    case "unverifiable":
    case "unconfigured":
      return "neutral";
  }
}

function verdictTone(verdict: ReviewVerdictKind): NonNullable<BadgeProps["tone"]> {
  switch (verdict) {
    case "approve":
      return "success";
    case "request_changes":
      return "danger";
    case "comment":
      return "accent";
  }
}

function formatVerdictLabel(verdict: ReviewVerdictKind): string {
  switch (verdict) {
    case "approve":
      return tr("Approve");
    case "request_changes":
      return tr("Request Changes");
    case "comment":
      return tr("Comment");
  }
}

export interface EvidenceCardProps {
  readonly canRevealFinding?: (finding: ReviewFinding) => boolean;
  readonly onRevealFinding?: (finding: ReviewFinding) => void;
  readonly onAddFindings?: ((findings: readonly ReviewFinding[]) => void) | undefined;
  readonly onOpenFormalVerification?: (() => void) | undefined;
  readonly threadId?: string | undefined;
  readonly evidence: ThreadEvidenceState;
  readonly isConnected: boolean;
  readonly canRunVerification?: boolean | undefined;
  readonly isTurnActive?: boolean | undefined;
  readonly onRunVerification?: ((baseTarget?: "local" | "remote") => void) | undefined;
  readonly mediaArtifacts?:
    | readonly MediaArtifact[]
    | Readonly<Record<string, MediaArtifact>>
    | undefined;
  readonly mediaSession?: MediaSessionManager | undefined;
  readonly mediaDeliveryMode?: MediaDeliveryMode | undefined;
}

export function EvidenceCard(props: EvidenceCardProps) {
  const mediaCtx = useMediaContext();
  const effectiveMediaSession = () => props.mediaSession ?? mediaCtx?.mediaSession;
  const effectiveDeliveryMode = () => props.mediaDeliveryMode ?? mediaCtx?.mediaDeliveryMode();
  const run = () => props.evidence.latestRun;
  const workspaceRun = () => props.evidence.latestWorkspaceRun;
  const capturedMedia = createMemo<readonly MediaArtifact[]>(() => {
    const source = props.mediaArtifacts ?? mediaCtx?.mediaArtifacts();
    if (!source) {
      return [];
    }
    const repoRunId = run()?.id;
    const wsRunId = workspaceRun()?.id;
    if (!repoRunId && !wsRunId) {
      return [];
    }
    const list = Array.isArray(source)
      ? (source as readonly MediaArtifact[])
      : Object.values(source as Readonly<Record<string, MediaArtifact>>);
    return list
      .filter(
        (artifact) =>
          (repoRunId !== undefined &&
            artifact.source.kind === "repository_verification" &&
            artifact.source.runId === repoRunId) ||
          (wsRunId !== undefined &&
            artifact.source.kind === "workspace_verification" &&
            artifact.source.runId === wsRunId),
      )
      .sort((a, b) => a.createdAt - b.createdAt);
  });
  const harvestWarnings = createMemo<readonly string[]>(() => {
    const repoWarnings = run()?.harvestWarnings ?? [];
    const wsWarnings = workspaceRun()?.harvestWarnings ?? [];
    return repoWarnings.length > 0 ? repoWarnings : wsWarnings;
  });
  const redGreenProof = () => props.evidence.redGreenProof;
  const verdict = () => props.evidence.latestVerdict;
  const delta = () => run()?.testDelta;
  const hasTestDeltaWarnings = () => {
    const d = delta();
    if (!d) return false;
    return (
      d.verificationSurfaceTouched ||
      d.upstreamLockedTestsTouched ||
      d.testFilesDeleted > 0 ||
      d.skipMarkersAdded > 0
    );
  };

  return (
    <section
      aria-label={tr("Verification Evidence")}
      data-evidence-card={props.threadId ?? ""}
      data-evidence-status={props.evidence.status}
      data-evidence-adoptable={String(props.evidence.adoptAllowed)}
      class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-2.5"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
            {tr("Evidence")}
          </span>
          <Show when={props.onOpenFormalVerification}>
            <Button
              size="sm"
              type="button"
              variant="ghost"
              class={`min-w-0 h-auto whitespace-normal text-left ap-link ${run()?.testDelta?.verificationSurfaceTouched ? "rounded-md bg-(--accent-surface) px-2 py-1 text-(--accent-fg)" : "py-1.5"}`}
              onClick={() => props.onOpenFormalVerification?.()}
            >
              {tr("Formal specs")}
            </Button>
          </Show>
          <Badge
            data-evidence-badge="true"
            data-evidence-status={props.evidence.status}
            tone={statusTone(props.evidence.status)}
            class="font-mono text-xs"
          >
            {props.evidence.badgeLabel}
          </Badge>
        </div>
        <Show when={!props.evidence.isNonGit && props.onRunVerification}>
          <Button
            size="sm"
            type="button"
            data-run-verification="true"
            aria-label={tr("Run Verification")}
            disabled={
              !props.isConnected ||
              props.canRunVerification === false ||
              props.evidence.status === "running" ||
              props.isTurnActive === true
            }
            onClick={() => props.onRunVerification?.("local")}
            class="shrink-0 rounded-md border border-(--border-strong) bg-(--bg-raised) px-2.5 py-1 text-xs font-medium text-(--fg-default) transition-colors hover:bg-(--bg-raised) disabled:cursor-not-allowed disabled:opacity-50"
          >
            {props.evidence.status === "running" ? tr("Verifying…") : tr("Run Verification")}
          </Button>
        </Show>
      </div>

      <Show when={props.evidence.isNonGit}>
        <div class="space-y-1.5">
          <p class="text-xs leading-relaxed text-(--fg-muted)">
            {tr(
              "Non-Git workspaces have no verifiable commit tree and cannot be merged or opened as a pull request.",
            )}
          </p>
          <Show when={workspaceRun()}>
            {(wsRun) => (
              <div
                data-workspace-manifest-evidence={wsRun().id}
                class="space-y-1 rounded-lg border border-(--accent-border) bg-(--bg-well) px-2.5 py-2 font-mono text-xs"
              >
                <div class="flex flex-wrap items-center justify-between gap-2 text-(--fg-default)">
                  <span>
                    {tr("Manifest SHA-256")}{" "}
                    <strong
                      data-workspace-manifest-hash="true"
                      title={wsRun().manifestSha256}
                      class="text-(--accent-fg)"
                    >
                      {shortEvidenceHash(wsRun().manifestSha256)}
                    </strong>
                  </span>
                  <span class="text-(--fg-muted)">
                    {tr(wsRun().fileCount === 1 ? "{count} file" : "{count} files", {
                      count: wsRun().fileCount,
                    })}{" "}
                    · {wsRun().totalBytes} B
                  </span>
                </div>
                <Show when={wsRun().sandboxMode}>
                  {(mode) => (
                    <div class="flex items-center justify-between gap-2 text-xs text-(--fg-muted)">
                      <span>{tr("manifest-only (no Git adopt)")}</span>
                      <span
                        class={
                          mode() === "human_approved_unsandboxed"
                            ? "text-(--danger-fg) font-semibold"
                            : "text-(--accent-fg)"
                        }
                      >
                        {mode() === "human_approved_unsandboxed"
                          ? tr("unsandboxed (approved)")
                          : tr("os_sandbox")}
                      </span>
                    </div>
                  )}
                </Show>
              </div>
            )}
          </Show>
        </div>
      </Show>

      <Show when={!props.evidence.isNonGit && !props.evidence.hasConfiguredSpec}>
        <p class="text-xs leading-relaxed text-(--fg-muted)">
          {tr(
            "No verification commands configured for this repository. Add commands in Settings to enforce tree-bound evidence checks.",
          )}
        </p>
      </Show>

      <Show when={run()}>
        {(latestRun) => (
          <div class="space-y-1.5 rounded-lg border border-(--border-subtle) bg-(--bg-well) px-2.5 py-2 font-mono text-xs">
            <div class="flex flex-wrap items-center justify-between gap-2 text-(--fg-default)">
              <span>
                {tr("base")}{" "}
                <strong title={latestRun().baseSha ?? undefined} class="text-(--fg-default)">
                  {shortEvidenceHash(latestRun().baseSha)}
                </strong>
              </span>
              <span>
                {tr("merged")}{" "}
                <strong title={latestRun().mergedTreeHash ?? undefined} class="text-(--accent-fg)">
                  {shortEvidenceHash(latestRun().mergedTreeHash)}
                </strong>
              </span>
              <span>
                {tr("head")}{" "}
                <strong title={latestRun().headTreeHash ?? undefined} class="text-(--fg-default)">
                  {shortEvidenceHash(latestRun().headTreeHash)}
                </strong>
              </span>
            </div>
            <Show when={latestRun().sandboxMode}>
              {(mode) => (
                <div class="flex items-center justify-between gap-2 text-xs text-(--fg-muted)">
                  <span>
                    {tr("scope: {scope}", {
                      scope:
                        latestRun().requestedScope === "contract_partial"
                          ? tr("contract_partial")
                          : tr("full_adoptable"),
                    })}
                  </span>
                  <span
                    class={
                      mode() === "human_approved_unsandboxed"
                        ? "text-(--danger-fg) font-semibold"
                        : "text-(--success-fg)"
                    }
                  >
                    {mode() === "human_approved_unsandboxed"
                      ? tr("unsandboxed (approved)")
                      : tr("os_sandbox")}
                  </span>
                </div>
              )}
            </Show>
          </div>
        )}
      </Show>

      <Show when={redGreenProof()}>
        {(rg) => (
          <div
            {...{ [proofAttribute("proof")]: rg().satisfied ? "verified" : "failed" }}
            class={`space-y-1.5 rounded-lg border px-2.5 py-2 text-xs ${
              rg().satisfied
                ? "border-(--success-border) bg-(--success-surface) text-(--success-fg)"
                : "border-(--danger-border) bg-(--danger-surface) text-(--danger-fg)"
            }`}
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-semibold uppercase tracking-wider text-(--fg-default)">
                {tr("Red → Green Proof")}
              </span>
              <Badge
                {...{ [proofAttribute("pill")]: "true" }}
                tone={rg().satisfied ? "success" : "danger"}
              >
                {rg().label}
              </Badge>
            </div>
            <div class="flex flex-wrap items-center gap-2 font-mono text-xs text-(--fg-default)">
              <Show when={rg().redTreeHash}>
                <span>{tr("red tree {p0}", { p0: shortEvidenceHash(rg().redTreeHash) })}</span>
              </Show>
              <Show when={rg().redExitCode !== null}>
                <span>{tr("red exit:{p0}", { p0: rg().redExitCode })}</span>
              </Show>
              <Show when={rg().greenExitCode !== null}>
                <span>{tr("green exit:{p0}", { p0: rg().greenExitCode })}</span>
              </Show>
              <Show when={rg().failureReason}>
                <span class="text-(--danger-fg)">{rg().failureReason}</span>
              </Show>
            </div>
            <Show when={rg().reproTestPaths.length > 0}>
              <div class="flex flex-wrap gap-1">
                <For each={rg().reproTestPaths}>
                  {(testPath) => (
                    <span
                      {...{ [proofAttribute("repro-path")]: testPath }}
                      class="rounded border border-(--border-strong) bg-(--bg-well) px-1.5 py-0.5 font-mono text-xs text-(--fg-default)"
                    >
                      {testPath}
                    </span>
                  )}
                </For>
              </div>
            </Show>
          </div>
        )}
      </Show>

      <Show when={props.evidence.flakySummary?.label}>
        {(label) => (
          <div
            data-evidence-flaky={String(props.evidence.flakySummary?.isFlaky === true)}
            class={`rounded-md border px-2 py-1 font-mono text-xs ${
              props.evidence.flakySummary?.isFlaky
                ? "border-(--privileged-border) bg-(--privileged-surface) text-(--privileged-fg)"
                : "border-(--border-subtle) bg-(--bg-well) text-(--fg-default)"
            }`}
          >
            {label()}
          </div>
        )}
      </Show>

      <Show when={hasTestDeltaWarnings()}>
        <section class="flex flex-wrap gap-1.5" aria-label={tr("Test Delta Warnings")}>
          <Show when={delta()?.verificationSurfaceTouched}>
            <span
              data-evidence-warning="surface"
              title={delta()?.touchedSurfacePaths.join(", ") || undefined}
              class="rounded-full border border-(--privileged-border) bg-(--privileged-surface) px-2 py-0.5 font-mono text-xs font-semibold text-(--privileged-fg)"
            >
              {tr("Surface Modified")}
            </span>
          </Show>
          <Show when={delta()?.upstreamLockedTestsTouched}>
            <span
              data-evidence-warning="locked-test"
              class="rounded-full border border-(--danger-border) bg-(--danger-surface) px-2 py-0.5 font-mono text-xs font-semibold text-(--danger-fg)"
            >
              {tr("Locked Test Touched")}
            </span>
          </Show>
          <Show when={(delta()?.testFilesDeleted ?? 0) > 0}>
            <span
              data-evidence-warning="tests-deleted"
              class="rounded-full border border-(--danger-border) bg-(--danger-surface) px-2 py-0.5 font-mono text-xs font-semibold text-(--danger-fg)"
            >
              {tr("Tests Deleted ({p0})", { p0: delta()?.testFilesDeleted ?? 0 })}
            </span>
          </Show>
          <Show when={(delta()?.skipMarkersAdded ?? 0) > 0}>
            <span
              data-evidence-warning="skip-added"
              class="rounded-full border border-(--privileged-border) bg-(--privileged-surface) px-2 py-0.5 font-mono text-xs font-semibold text-(--privileged-fg)"
            >
              {tr("Skip Added ({p0})", { p0: delta()?.skipMarkersAdded ?? 0 })}
            </span>
          </Show>
        </section>
      </Show>

      <Show
        when={
          (props.evidence.status === "stale" ||
            props.evidence.status === "workspace_manifest_stale") &&
          props.evidence.staleReasons.length > 0
        }
      >
        <p class="rounded border border-(--privileged-border) bg-(--privileged-surface) px-2 py-1 text-xs text-(--privileged-fg)">
          {props.evidence.staleReasons[0]}
        </p>
      </Show>

      <Show when={capturedMedia().length > 0 || harvestWarnings().length > 0}>
        <section
          aria-label={tr("Captured Media")}
          data-evidence-captured-media={run()?.id ?? workspaceRun()?.id ?? ""}
          class="space-y-1.5 rounded-lg border border-(--border-subtle) bg-(--bg-well) p-2.5"
        >
          <div class="text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
            {tr("Captured Media")}
          </div>
          <Show when={capturedMedia().length > 0}>
            <MediaGallery
              artifacts={capturedMedia()}
              mediaSession={effectiveMediaSession()}
              mediaDeliveryMode={effectiveDeliveryMode()}
              label={tr("Captured verification media")}
            />
          </Show>
          <Show when={harvestWarnings().length > 0}>
            <ul class="space-y-0.5 text-xs text-(--privileged-fg)">
              <For each={harvestWarnings()}>{(warning) => <li>{warning}</li>}</For>
            </ul>
          </Show>
        </section>
      </Show>

      <Show when={props.evidence.status === "failed" && (run() || workspaceRun())}>
        <div class="rounded border border-(--danger-border) bg-(--danger-surface) px-2.5 py-1.5 font-mono text-xs text-(--danger-fg)">
          {(() => {
            const r = run();
            if (r) {
              return (
                [
                  r.failureKind ? tr(r.failureKind) : null,
                  r.failedCommandId ? tr("cmd:{id}", { id: r.failedCommandId }) : null,
                  r.exitCode !== null ? tr("exit:{code}", { code: r.exitCode }) : null,
                  r.errorKind,
                ]
                  .filter(Boolean)
                  .join(" · ") || tr("Verification run did not pass.")
              );
            }
            const ws = workspaceRun();
            if (ws) {
              return (
                [
                  tr(ws.status),
                  ws.failedCommandId ? tr("cmd:{id}", { id: ws.failedCommandId }) : null,
                  ws.exitCode !== null ? tr("exit:{code}", { code: ws.exitCode }) : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || tr("Workspace manifest verification did not pass.")
              );
            }
            return tr("Verification run did not pass.");
          })()}
        </div>
      </Show>

      <Show when={props.evidence.status === "unmergeable" && run()?.conflictingFiles.length}>
        <div class="flex flex-wrap gap-1">
          <For each={run()?.conflictingFiles ?? []}>
            {(filePath) => (
              <span class="rounded border border-(--danger-border) bg-(--danger-surface) px-1.5 py-0.5 font-mono text-xs text-(--danger-fg)">
                {filePath}
              </span>
            )}
          </For>
        </div>
      </Show>

      <Show when={verdict()}>
        {(v) => (
          <div
            data-evidence-verdict={v().verdict}
            data-evidence-independence={v().independence}
            class="space-y-1 rounded-lg border border-(--border-subtle) bg-(--bg-well) px-2.5 py-2"
          >
            <div class="flex flex-wrap items-center justify-between gap-1.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
                  {tr("Review Verdict")}
                </span>
                <Badge tone={verdictTone(v().verdict)} class="font-mono text-xs">
                  {formatVerdictLabel(v().verdict)}
                </Badge>
                <span
                  class={`rounded-full border px-1.5 py-0.5 font-mono text-xs ${
                    v().independence === "independent"
                      ? "border-(--accent-border) bg-(--accent-surface) text-(--accent-fg)"
                      : "border-(--privileged-border) bg-(--privileged-surface) text-(--privileged-fg)"
                  }`}
                >
                  {tr(v().independence)} · {v().reviewerFamily}
                </span>
              </div>
              <Show when={!props.evidence.verdictMatchesLatestTree}>
                <span class="font-mono text-xs text-(--privileged-fg)">{tr("older tree")}</span>
              </Show>
            </div>
            <p class="text-xs leading-snug text-(--fg-default)">{v().summary}</p>
            <Show when={props.evidence.verdictHistory?.length > 1}>
              <ol data-evidence-review-rounds class="min-w-0 space-y-1 text-xs">
                <For each={props.evidence.verdictHistory}>
                  {(round, i) => (
                    <li class="min-w-0">
                      <div class="flex flex-wrap items-center gap-1">
                        <span>{tr("Round {p0}", { p0: i() + 1 })}</span>
                        <Badge tone={verdictTone(round.verdict)}>
                          {round.verdict === "request_changes"
                            ? tr("Request Changes (round)")
                            : formatVerdictLabel(round.verdict)}
                        </Badge>
                        <span>
                          {round.reviewerFamily} · {shortEvidenceHash(round.targetTreeHash)}
                        </span>
                      </div>
                      <p class="truncate" title={round.summary}>
                        {round.summary}
                      </p>
                    </li>
                  )}
                </For>
              </ol>
            </Show>
            <Show when={v().findings.length > 0}>
              <details data-review-findings="" class="space-y-2 text-xs">
                <summary class="cursor-pointer font-mono text-(--fg-muted)">
                  {tr(v().findings.length === 1 ? "{count} finding" : "{count} findings", {
                    count: v().findings.length,
                  })}
                </summary>
                <Show when={props.onAddFindings}>
                  <Button
                    size="sm"
                    data-add-findings=""
                    onClick={() => props.onAddFindings?.(v().findings)}
                  >
                    {tr("Add findings to feedback")}
                  </Button>
                </Show>
                <For each={v().findings}>
                  {(finding) => {
                    const location = () => finding.file + (finding.line ? `:${finding.line}` : "");
                    return (
                      <div
                        class="space-y-1 border-t border-(--border-subtle) pt-2 break-words"
                        data-review-finding={finding.severity}
                      >
                        <div class="flex flex-wrap items-center gap-1">
                          <Badge
                            tone={
                              finding.severity === "warning"
                                ? "privileged"
                                : finding.severity === "info"
                                  ? "accent"
                                  : "danger"
                            }
                          >
                            {finding.severity}
                          </Badge>
                          <Show when={finding.file}>
                            <Show
                              when={props.canRevealFinding?.(finding)}
                              fallback={<code>{location()}</code>}
                            >
                              <Button
                                variant="ghost"
                                size="sm"
                                class="min-w-0 h-auto whitespace-normal break-all font-mono text-xs"
                                data-reveal-finding={location()}
                                onClick={() => props.onRevealFinding?.(finding)}
                              >
                                {location()}
                              </Button>
                            </Show>
                          </Show>
                        </div>
                        <p class="whitespace-pre-wrap">{finding.message}</p>
                        <Show when={finding.suggestion}>
                          <p class="whitespace-pre-wrap text-(--fg-muted)">
                            {tr("Suggestion")} · {finding.suggestion}
                          </p>
                        </Show>
                        <Show when={props.onAddFindings}>
                          <Button
                            size="sm"
                            data-add-finding=""
                            onClick={() => props.onAddFindings?.([finding])}
                          >
                            {tr("+ Add to feedback")}
                          </Button>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </details>
            </Show>
          </div>
        )}
      </Show>
    </section>
  );
}
