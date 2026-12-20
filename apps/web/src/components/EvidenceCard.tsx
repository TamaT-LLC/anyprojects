import type { MediaArtifact, MediaDeliveryMode, ReviewVerdictKind } from "@anyprojects/contracts";
import { createMemo, For, Show } from "solid-js";
import { type EvidenceStatus, shortEvidenceHash, type ThreadEvidenceState } from "../evidence.js";
import type { MediaSessionManager } from "../media-session.js";
import { MediaGallery, useMediaContext } from "./MediaGallery.js";

function statusBadgeClasses(status: EvidenceStatus): string {
  switch (status) {
    case "verified_full":
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-200";
    case "workspace_manifest_verified":
      return "border-sky-500/40 bg-sky-500/15 text-sky-200";
    case "contract_partial":
    case "workspace_manifest_stale":
    case "stale":
    case "awaiting_approval":
      return "border-amber-500/40 bg-amber-500/15 text-amber-200";
    case "running":
      return "border-sky-500/40 bg-sky-500/15 text-sky-200";
    case "failed":
    case "unmergeable":
      return "border-rose-500/40 bg-rose-500/15 text-rose-200";
    case "unverifiable":
    case "unconfigured":
      return "border-zinc-700 bg-zinc-800/80 text-zinc-300";
  }
}

function verdictBadgeClasses(verdict: ReviewVerdictKind): string {
  switch (verdict) {
    case "approve":
      return "border-emerald-500/35 bg-emerald-500/15 text-emerald-200";
    case "request_changes":
      return "border-rose-500/35 bg-rose-500/15 text-rose-200";
    case "comment":
      return "border-sky-500/35 bg-sky-500/15 text-sky-200";
  }
}

function formatVerdictLabel(verdict: ReviewVerdictKind): string {
  switch (verdict) {
    case "approve":
      return "Approve";
    case "request_changes":
      return "Request Changes";
    case "comment":
      return "Comment";
  }
}

export interface EvidenceCardProps {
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
      aria-label="Verification Evidence"
      data-evidence-card={props.threadId ?? ""}
      data-evidence-status={props.evidence.status}
      data-evidence-adoptable={String(props.evidence.adoptAllowed)}
      class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2.5"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            Evidence
          </span>
          <Show when={props.onOpenFormalVerification}>
            <button
              type="button"
              class="ap-link"
              classList={{
                "rounded-md bg-sky-900 px-2 py-1 text-sky-100":
                  !!run()?.testDelta?.verificationSurfaceTouched,
              }}
              onClick={() => props.onOpenFormalVerification?.()}
            >
              Formal specs
            </button>
          </Show>
          <span
            data-evidence-badge="true"
            data-evidence-status={props.evidence.status}
            class={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${statusBadgeClasses(
              props.evidence.status,
            )}`}
          >
            {props.evidence.badgeLabel}
          </span>
        </div>
        <Show when={!props.evidence.isNonGit && props.onRunVerification}>
          <button
            type="button"
            data-run-verification="true"
            aria-label="Run Verification"
            disabled={
              !props.isConnected ||
              props.canRunVerification === false ||
              props.evidence.status === "running" ||
              props.isTurnActive === true
            }
            onClick={() => props.onRunVerification?.("local")}
            class="shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-zinc-100 transition-colors hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {props.evidence.status === "running" ? "Verifying…" : "Run Verification"}
          </button>
        </Show>
      </div>

      <Show when={props.evidence.isNonGit}>
        <div class="space-y-1.5">
          <p class="text-[11.5px] leading-relaxed text-zinc-400">
            Non-Git workspaces have no verifiable commit tree and cannot be merged or opened as a
            pull request.
          </p>
          <Show when={workspaceRun()}>
            {(wsRun) => (
              <div
                data-workspace-manifest-evidence={wsRun().id}
                class="space-y-1 rounded-lg border border-sky-500/25 bg-zinc-950/60 px-2.5 py-2 font-mono text-[10.5px]"
              >
                <div class="flex flex-wrap items-center justify-between gap-2 text-zinc-300">
                  <span>
                    Manifest SHA-256{" "}
                    <strong
                      data-workspace-manifest-hash="true"
                      title={wsRun().manifestSha256}
                      class="text-sky-300"
                    >
                      {shortEvidenceHash(wsRun().manifestSha256)}
                    </strong>
                  </span>
                  <span class="text-zinc-400">
                    {wsRun().fileCount} {wsRun().fileCount === 1 ? "file" : "files"} ·{" "}
                    {wsRun().totalBytes} B
                  </span>
                </div>
                <Show when={wsRun().sandboxMode}>
                  {(mode) => (
                    <div class="flex items-center justify-between gap-2 text-[10px] text-zinc-400">
                      <span>manifest-only (no Git adopt)</span>
                      <span
                        class={
                          mode() === "human_approved_unsandboxed"
                            ? "text-rose-300 font-semibold"
                            : "text-sky-300/90"
                        }
                      >
                        {mode() === "human_approved_unsandboxed"
                          ? "unsandboxed (approved)"
                          : "os_sandbox"}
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
        <p class="text-[11.5px] leading-relaxed text-zinc-400">
          No verification commands configured for this repository. Add commands in Settings to
          enforce tree-bound evidence checks.
        </p>
      </Show>

      <Show when={run()}>
        {(latestRun) => (
          <div class="space-y-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/60 px-2.5 py-2 font-mono text-[10.5px]">
            <div class="flex flex-wrap items-center justify-between gap-2 text-zinc-300">
              <span>
                base{" "}
                <strong title={latestRun().baseSha ?? undefined} class="text-zinc-100">
                  {shortEvidenceHash(latestRun().baseSha)}
                </strong>
              </span>
              <span>
                merged{" "}
                <strong title={latestRun().mergedTreeHash ?? undefined} class="text-sky-300">
                  {shortEvidenceHash(latestRun().mergedTreeHash)}
                </strong>
              </span>
              <span>
                head{" "}
                <strong title={latestRun().headTreeHash ?? undefined} class="text-zinc-200">
                  {shortEvidenceHash(latestRun().headTreeHash)}
                </strong>
              </span>
            </div>
            <Show when={latestRun().sandboxMode}>
              {(mode) => (
                <div class="flex items-center justify-between gap-2 text-[10px] text-zinc-400">
                  <span>
                    scope:{" "}
                    {latestRun().requestedScope === "contract_partial"
                      ? "contract_partial"
                      : "full_adoptable"}
                  </span>
                  <span
                    class={
                      mode() === "human_approved_unsandboxed"
                        ? "text-rose-300 font-semibold"
                        : "text-emerald-300/90"
                    }
                  >
                    {mode() === "human_approved_unsandboxed"
                      ? "unsandboxed (approved)"
                      : "os_sandbox"}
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
            data-red-green-proof={rg().satisfied ? "verified" : "failed"}
            class={`space-y-1.5 rounded-lg border px-2.5 py-2 text-[10.5px] ${
              rg().satisfied
                ? "border-emerald-500/35 bg-emerald-950/25 text-emerald-100"
                : "border-rose-500/45 bg-rose-950/35 text-rose-100"
            }`}
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-300">
                Red → Green Proof
              </span>
              <span
                data-red-green-pill="true"
                class={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                  rg().satisfied
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                    : "border-rose-500/45 bg-rose-500/20 text-rose-200"
                }`}
              >
                {rg().label}
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-2 font-mono text-[10px] text-zinc-300">
              <Show when={rg().redTreeHash}>
                <span>red tree {shortEvidenceHash(rg().redTreeHash)}</span>
              </Show>
              <Show when={rg().redExitCode !== null}>
                <span>red exit:{rg().redExitCode}</span>
              </Show>
              <Show when={rg().greenExitCode !== null}>
                <span>green exit:{rg().greenExitCode}</span>
              </Show>
              <Show when={rg().failureReason}>
                <span class="text-rose-200">{rg().failureReason}</span>
              </Show>
            </div>
            <Show when={rg().reproTestPaths.length > 0}>
              <div class="flex flex-wrap gap-1">
                <For each={rg().reproTestPaths}>
                  {(testPath) => (
                    <span
                      data-red-green-repro-path={testPath}
                      class="rounded border border-zinc-700/80 bg-zinc-950/70 px-1.5 py-0.5 font-mono text-[10px] text-zinc-200"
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
            class={`rounded-md border px-2 py-1 font-mono text-[10.5px] ${
              props.evidence.flakySummary?.isFlaky
                ? "border-amber-500/40 bg-amber-950/40 text-amber-200"
                : "border-zinc-800 bg-zinc-950/60 text-zinc-300"
            }`}
          >
            {label()}
          </div>
        )}
      </Show>

      <Show when={hasTestDeltaWarnings()}>
        <section class="flex flex-wrap gap-1.5" aria-label="Test Delta Warnings">
          <Show when={delta()?.verificationSurfaceTouched}>
            <span
              data-evidence-warning="surface"
              title={delta()?.touchedSurfacePaths.join(", ") || undefined}
              class="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-200"
            >
              Surface Modified
            </span>
          </Show>
          <Show when={delta()?.upstreamLockedTestsTouched}>
            <span
              data-evidence-warning="locked-test"
              class="rounded-full border border-rose-500/45 bg-rose-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-rose-200"
            >
              Locked Test Touched
            </span>
          </Show>
          <Show when={(delta()?.testFilesDeleted ?? 0) > 0}>
            <span
              data-evidence-warning="tests-deleted"
              class="rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-rose-200"
            >
              Tests Deleted ({delta()?.testFilesDeleted ?? 0})
            </span>
          </Show>
          <Show when={(delta()?.skipMarkersAdded ?? 0) > 0}>
            <span
              data-evidence-warning="skip-added"
              class="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-200"
            >
              Skip Added ({delta()?.skipMarkersAdded ?? 0})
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
        <p class="rounded border border-amber-500/30 bg-amber-950/30 px-2 py-1 text-[11px] text-amber-200">
          {props.evidence.staleReasons[0]}
        </p>
      </Show>

      <Show when={capturedMedia().length > 0 || harvestWarnings().length > 0}>
        <section
          aria-label="Captured Media"
          data-evidence-captured-media={run()?.id ?? workspaceRun()?.id ?? ""}
          class="space-y-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-2.5"
        >
          <div class="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            Captured Media
          </div>
          <Show when={capturedMedia().length > 0}>
            <MediaGallery
              artifacts={capturedMedia()}
              mediaSession={effectiveMediaSession()}
              mediaDeliveryMode={effectiveDeliveryMode()}
              label="Captured verification media"
            />
          </Show>
          <Show when={harvestWarnings().length > 0}>
            <ul class="space-y-0.5 text-[10.5px] text-amber-300">
              <For each={harvestWarnings()}>{(warning) => <li>{warning}</li>}</For>
            </ul>
          </Show>
        </section>
      </Show>

      <Show when={props.evidence.status === "failed" && (run() || workspaceRun())}>
        <div class="rounded border border-rose-500/35 bg-rose-950/35 px-2.5 py-1.5 font-mono text-[10.5px] text-rose-200">
          {(() => {
            const r = run();
            if (r) {
              return (
                [
                  r.failureKind,
                  r.failedCommandId ? `cmd:${r.failedCommandId}` : null,
                  r.exitCode !== null ? `exit:${r.exitCode}` : null,
                  r.errorKind,
                ]
                  .filter(Boolean)
                  .join(" · ") || "Verification run did not pass."
              );
            }
            const ws = workspaceRun();
            if (ws) {
              return (
                [
                  ws.status,
                  ws.failedCommandId ? `cmd:${ws.failedCommandId}` : null,
                  ws.exitCode !== null ? `exit:${ws.exitCode}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || "Workspace manifest verification did not pass."
              );
            }
            return "Verification run did not pass.";
          })()}
        </div>
      </Show>

      <Show when={props.evidence.status === "unmergeable" && run()?.conflictingFiles.length}>
        <div class="flex flex-wrap gap-1">
          <For each={run()?.conflictingFiles ?? []}>
            {(filePath) => (
              <span class="rounded border border-rose-500/35 bg-rose-950/50 px-1.5 py-0.5 font-mono text-[10px] text-rose-200">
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
            class="space-y-1 rounded-lg border border-zinc-800/80 bg-zinc-950/50 px-2.5 py-2"
          >
            <div class="flex flex-wrap items-center justify-between gap-1.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  Review Verdict
                </span>
                <span
                  class={`rounded-full border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${verdictBadgeClasses(
                    v().verdict,
                  )}`}
                >
                  {formatVerdictLabel(v().verdict)}
                </span>
                <span
                  class={`rounded-full border px-1.5 py-0.5 font-mono text-[10px] ${
                    v().independence === "independent"
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                      : "border-amber-500/30 bg-amber-500/10 text-amber-200"
                  }`}
                >
                  {v().independence} · {v().reviewerFamily}
                </span>
              </div>
              <Show when={!props.evidence.verdictMatchesLatestTree}>
                <span class="font-mono text-[10px] text-amber-300">older tree</span>
              </Show>
            </div>
            <p class="text-[11.5px] leading-snug text-zinc-300">{v().summary}</p>
            <Show when={v().findings.length > 0}>
              <p class="font-mono text-[10px] text-zinc-400">
                {v().findings.length} {v().findings.length === 1 ? "finding" : "findings"}
              </p>
            </Show>
          </div>
        )}
      </Show>
    </section>
  );
}
