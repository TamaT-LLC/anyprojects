import type { ArenaPreviewResult, ToolCallItem } from "@anyprojects/contracts";
import { createSignal, For, Show } from "solid-js";
import {
  type ArenaAdoptionStrategy,
  type ArenaWorkerEntry,
  outcome,
  reviewCautions,
} from "../arena-review.js";
import { isAdoptionAllowedForThread, type ThreadEvidenceState } from "../evidence.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { EvidenceCard } from "./EvidenceCard.js";

export function ArenaDecision(props: {
  entry: ArenaWorkerEntry | undefined;
  discard: boolean;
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
    if (props.close) return "Close this comparison?";
    if (props.discard) return "Discard this comparison?";
    const entry = props.entry;
    return entry ? `Choose ${props.labelFor(entry)}?` : "Version unavailable";
  };
  return (
    <ConfirmationDialog title={title()} onClose={props.onClose}>
      <Show when={props.repositoryPath}>
        {(path) => (
          <p class="break-all text-sm text-zinc-300">
            Repository · <code>{path()}</code>
          </p>
        )}
      </Show>
      <Show when={props.close}>
        <p>
          All candidate versions will be archived and their temporary workspaces removed. No
          repository branch will be modified.
        </p>
      </Show>
      <Show when={props.discard && !props.close}>
        <p>
          All {props.count} versions will be archived. Their separate workspaces will be removed. No
          version will be merged.
        </p>
      </Show>
      <Show when={props.entry}>
        {(entry) => (
          <>
            <p class="ap-review-outcome">{outcome(entry())}</p>
            <For each={reviewCautions(entry(), props.checks)}>
              {(item) => <p class="ap-caution">{item.detail}</p>}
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
              <p class="ap-caution">
                You attached your own preview. Check that it matches this version’s branch.
              </p>
            </Show>
            <Show when={predatesRun()}>
              <p class="ap-caution">
                The preview was created before this run. Check the latest changes before proceeding.
              </p>
            </Show>
            <label>
              How should this version be applied?
              <select
                aria-label="Adoption Strategy"
                value={strategy()}
                onChange={(ev) => setStrategy(ev.currentTarget.value === "pr" ? "pr" : "merge")}
              >
                <option value="merge">Merge into {props.branch || "the base branch"}</option>
                <option value="pr">Create or update a pull request</option>
              </select>
            </label>
            <p>
              {strategy() === "merge"
                ? "This applies the changes to the local base branch."
                : "This can push the branch and publish a pull request on GitHub."}{" "}
              The other versions will be archived and their workspaces removed.
            </p>
          </>
        )}
      </Show>
      <Show when={!props.valid}>
        <p role="alert">This comparison changed. Cancel and review it again.</p>
      </Show>
      <footer>
        <button type="button" class="ap-compare-button" onClick={props.onClose}>
          Cancel
        </button>
        <button
          type="button"
          class={props.discard && !props.close ? "ap-danger" : "ap-choose"}
          data-confirm-arena={props.discard ? "discard" : "adopt"}
          disabled={!props.valid || !adoptAllowedByEvidence()}
          onClick={() => props.onConfirm(strategy())}
        >
          {props.close
            ? "Close comparison"
            : props.discard
              ? "Discard all versions"
              : strategy() === "merge"
                ? "Confirm merge"
                : "Confirm pull request"}
        </button>
      </footer>
    </ConfirmationDialog>
  );
}
