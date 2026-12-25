import type { DesktopUpdateStatus } from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";

export function manualUpdateGuidance(update: DesktopUpdateStatus) {
  if (update.kind !== "available" || !update.manualUpdate) return null;
  const args = { p0: update.version };
  switch (update.manualUpdate) {
    case "rollback_failed":
      return tr("Previous update rollback failed. Reinstall AnyProjects manually.");
    case "translocated":
      return tr(
        "AnyProjects v{p0} is available. Move AnyProjects.app to /Applications and reopen it to update.",
        args,
      );
    case "readonly":
      return tr(
        "AnyProjects v{p0} is available. This location is read-only. Install the new version in a writable folder.",
        args,
      );
    case "apt":
      return tr("AnyProjects v{p0} is available. Update with apt or install the new .deb.", args);
    case "signature":
      return tr(
        "AnyProjects v{p0} is available. The signature could not be verified. Download and verify the release manually.",
        args,
      );
  }
}

export function updateErrorText(message: string) {
  switch (message) {
    case "Active turns did not finish in time. The update was cancelled.":
    case "Previous update rollback failed. Reinstall AnyProjects manually.":
    case "Could not start the update.":
    case "no update available":
    case "a drain is already in progress":
      return tr(message);
    default:
      return message;
  }
}
