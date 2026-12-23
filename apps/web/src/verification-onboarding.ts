import type { FormalVerificationCatalog, Thread } from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";

export type VerificationLayer = "boundaries" | "tla" | "lean" | "ui";
export type StartVerificationOnboarding = (input: {
  catalog: FormalVerificationCatalog;
  layer: VerificationLayer | undefined;
}) => void;

const names = { boundaries: "Boundaries", tla: "TLA+", lean: "Lean 4", ui: "UI & Feature Map" };

export function verificationPrompt(
  name: string,
  catalog: FormalVerificationCatalog,
  layer?: VerificationLayer,
) {
  const repo = JSON.stringify(name);
  const request = layer
    ? tr("Check whether {p0} fits {p1}.", { p0: names[layer], p1: repo })
    : tr("Recommend verification layers for {p0}.", { p0: repo });
  const counts = `Verify · Boundaries ${catalog.boundaries.length} / TLA+ ${catalog.tla.length} / Lean 4 ${catalog.lean.length} / UI & Feature Map ${catalog.ui.length}`;
  const guide = `get_verification_playbook(phase="assess"${layer ? `, layer="${layer}"` : ""})`;
  return [
    request,
    counts,
    tr("Use {p0} to analyze and propose only. Do not change files or start Workers.", {
      p0: guide,
    }),
  ].join("\n");
}

export function onboardingDisabledReason(input: {
  synced: boolean;
  allowed: boolean;
  acceptsTurns: boolean;
  coordinator: Pick<Thread, "status"> | undefined;
  pendingQuestion: boolean;
  sending: boolean;
}) {
  if (!input.synced) return tr("Wait for the workspace to connect and finish syncing.");
  if (!input.allowed) return tr("You don’t have permission to send prompts.");
  if (!input.acceptsTurns) return tr("New requests are paused during the update.");
  const status = input.coordinator?.status;
  if (!status || status === "archived") return tr("No Coordinator is available for this project.");
  if (input.pendingQuestion) return tr("Answer the Coordinator’s question first.");
  if (
    input.sending ||
    status === "running" ||
    status === "queued" ||
    status === "awaiting_permission"
  )
    return tr("The Coordinator is busy. Wait for it to finish.");
  return undefined;
}
