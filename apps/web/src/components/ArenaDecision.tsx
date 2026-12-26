import type { ArenaPreviewResult, ToolCallItem } from "@anyprojects/contracts";
import { createSignal, For, Show } from "solid-js";
import {
  type ArenaAdoptionStrategy,
  type ArenaWorkerEntry,
  outcome,
  reviewCautions,
} from "../arena-review.js";
import { isAdoptionAllowedForThread, type ThreadEvidenceState } from "../evidence.js";
import { t as tr } from "../i18n/index.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { EvidenceCard } from "./EvidenceCard.js";
import { Button, CodeWell, FieldLabel, Notice, Select } from "./ui/index.js";

export function ArenaDecision(props: {
  entry: ArenaWorkerEntry | undefined;
  discard: boolean;
  workspace?: boolean;
  close?: boolean;
  count: number;
  labelFor: (entry: ArenaWorkerEntry) => string;
  branch: string | null | undefined;
  repositoryPath: string | undefined;
  attached: boolean;
  preview: ArenaPreviewResult | undefined;
  checks: readonly ToolCallItem[];
  evidence?: ThreadEvidenceState | undefined;
  isConnected?: boolean | undefined;
  canRunVerification?: boolean | undefined;
  onRunVerification?: ((baseTarget?: "local" | "remote") => void) | undefined;
  valid: boolean;
  onClose: () => void;
  onConfirm: (strategy: ArenaAdoptionStrategy) => void;
}) {
  const [strategy, setStrategy] = createSignal<ArenaAdoptionStrategy>("merge");
  const adoptAllowedByEvidence = () =>
    props.discard || !props.evidence || isAdoptionAllowedForThread(props.evidence);
  const predatesRun = () => {
    const site = props.preview;
    return (
      !props.attached &&
      site &&
      site.kind !== "unavailable" &&
      site.modifiedAt < (props.entry?.latestTurn?.startedAt ?? 0)
    );
  };
  const title = () => {
    if (props.close) return tr("Close this comparison?");
    if (props.discard) return tr("Discard this comparison?");
    const entry = props.entry;
    return entry ? tr("Choose {p0}?", { p0: props.labelFor(entry) }) : tr("Version unavailable");
  };
  return (
    <ConfirmationDialog title={title()} onClose={props.onClose}>
      <Show when={props.repositoryPath}>
        {(path) => (
          <p class="break-all">
            {tr("Repository ·")} <code>{path()}</code>
          </p>
        )}
      </Show>
      <Show when={props.workspace}>
        <p>
          {props.discard
            ? tr("Archive all candidates?")
            : tr("Keep this result and archive the other candidates.")}
        </p>
      </Show>
      <Show when={!props.workspace}>
        <Show when={props.close}>
          <p>
            {tr(
              "All candidate versions will be archived and their temporary workspaces removed. No repository branch will be modified.",
            )}
          </p>
        </Show>
        <Show when={props.discard && !props.close}>
          <p>
            {tr(
              "All {p0} versions will be archived. Their separate workspaces will be removed. No version will be merged.",
              { p0: props.count },
            )}
          </p>
        </Show>
        <Show when={props.entry}>
          {(entry) => (
            <>
              <CodeWell class="max-h-52 whitespace-pre-wrap">{outcome(entry())}</CodeWell>
              <For each={reviewCautions(entry(), props.checks)}>
                {(item) => <Notice tone="caution">{item.detail}</Notice>}
              </For>
              <Show when={props.evidence}>
                {(ev) => (
                  <EvidenceCard
                    threadId={entry().threadId}
                    evidence={ev()}
                    isConnected={props.isConnected ?? true}
                    canRunVerification={props.canRunVerification}
                    isTurnActive={entry().hasActiveTurn}
                    onRunVerification={props.onRunVerification}
                  />
                )}
              </Show>
              <Show when={props.attached}>
                <Notice tone="caution">
                  {tr(
                    "You attached your own preview. Check that it matches this version’s branch.",
                  )}
                </Notice>
              </Show>
              <Show when={predatesRun()}>
                <Notice tone="caution">
                  {tr(
                    "The preview was created before this run. Check the latest changes before proceeding.",
                  )}
                </Notice>
              </Show>
              <FieldLabel>
                {tr("How should this version be applied?")}
                <Select
                  aria-label={tr("Adoption Strategy")}
                  value={strategy()}
                  onChange={(ev) => setStrategy(ev.currentTarget.value === "pr" ? "pr" : "merge")}
                >
                  <option value="merge">
                    {tr("Merge into {p0}", { p0: props.branch || tr("the base branch") })}
                  </option>
                  <option value="pr">{tr("Create or update a pull request")}</option>
                </Select>
              </FieldLabel>
              <p>
                {strategy() === "merge"
                  ? tr(
                      "This applies the changes to the local base branch. The other versions will be archived and their workspaces removed.",
                    )
                  : tr(
                      "This can push the branch and publish a pull request on GitHub. The other versions will be archived and their workspaces removed.",
                    )}
              </p>
            </>
          )}
        </Show>
      </Show>
      <Show when={!props.valid}>
        <Notice tone="danger">{tr("This comparison changed. Cancel and review it again.")}</Notice>
      </Show>
      <footer class="mt-5 flex flex-wrap items-center justify-end gap-2">
        <Button type="button" onClick={props.onClose}>
          {tr("Cancel")}
        </Button>
        <Button
          type="button"
          variant={props.discard && !props.close ? "danger" : "primary"}
          data-confirm-arena={props.discard ? "discard" : "adopt"}
          disabled={!props.valid || !adoptAllowedByEvidence()}
          onClick={() => props.onConfirm(strategy())}
        >
          {props.close
            ? tr("Close comparison")
            : props.discard
              ? tr("Discard all versions")
              : props.workspace
                ? tr("Select this result")
                : strategy() === "merge"
                  ? tr("Confirm merge")
                  : tr("Confirm pull request")}
        </Button>
      </footer>
    </ConfirmationDialog>
  );
}
