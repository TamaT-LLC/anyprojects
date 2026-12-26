import { createSignal } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { Button } from "./ui/index.js";

export function textOnlyPreview() {
  return (
    typeof window !== "undefined" &&
    (window as { anyprojectsDesktop?: { rendererSandboxed?: boolean } }).anyprojectsDesktop
      ?.rendererSandboxed === false
  );
}

export function TextOnlyPreview(props: { path: string }) {
  const [failed, setFailed] = createSignal(false);
  return (
    <div class="flex min-w-0 flex-wrap items-center gap-2 p-2 text-sm">
      <code class="select-text break-all">{props.path}</code>
      <Button
        size="sm"
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(props.path);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      >
        {tr("Copy path")}
      </Button>
      {failed() && <span role="status">{tr("Select the path to copy it manually.")}</span>}
    </div>
  );
}
