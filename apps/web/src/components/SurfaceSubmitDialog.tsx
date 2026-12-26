import type { ElicitationFormSchema, ElicitationResponseContent } from "@anyprojects/contracts";
import { For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { Button, Notice } from "./ui/index.js";

export function SurfaceSubmitDialog(props: {
  title: string;
  revision: number;
  schema: ElicitationFormSchema;
  values: ElicitationResponseContent;
  reason: string;
  resubmit: boolean;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <ConfirmationDialog
      title={props.resubmit ? tr("Review resubmission") : tr("Review submission")}
      onClose={props.onClose}
    >
      <p>
        {props.title} · {tr("Revision {p0}", { p0: String(props.revision) })}
      </p>
      <dl class="ap-surface-values">
        <For each={Object.entries(props.schema.properties)}>
          {([id, field]) => (
            <>
              <dt>
                <bdi>{field.title || id}</bdi>{" "}
                <Show when={field.title && field.title !== id}>
                  <small>
                    <bdi>{id}</bdi>
                  </small>
                </Show>
              </dt>
              <dd>
                <bdi>
                  {Object.hasOwn(props.values, id)
                    ? JSON.stringify(props.values[id])
                    : tr("Not entered")}
                </bdi>
              </dd>
            </>
          )}
        </For>
      </dl>
      <Show when={props.reason}>
        <Notice tone="danger">{props.reason}</Notice>
      </Show>
      <footer>
        <Button type="button" variant="secondary" onClick={props.onClose}>
          {tr("Cancel")}
        </Button>
        <Button
          type="button"
          variant="primary"
          data-surface-submit
          disabled={!!props.reason}
          onClick={() => {
            if (!props.reason) props.onSubmit();
          }}
        >
          {tr("Submit")}
        </Button>
      </footer>
    </ConfirmationDialog>
  );
}
