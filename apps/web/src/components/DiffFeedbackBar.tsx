import { For, Show } from "solid-js";
import { type FeedbackActions, feedbackLocation, feedbackPrompt } from "../diff-feedback.js";
import { t } from "../i18n/index.js";
import { Button, Card, Textarea } from "./ui/index.js";

export function DiffFeedbackBar(props: { feedback: FeedbackActions; worker: string }) {
  const draft = () => props.feedback.draft;
  const ready = () => draft().items.every((item) => item.text.trim().length > 0);
  const prompt = () => feedbackPrompt(draft(), props.worker);
  return (
    <Show when={draft().items.length}>
      <Card padding="sm" data-diff-feedback="">
        <div class="space-y-2 text-xs">
          <strong>{t("Feedback ({p0})", { p0: draft().items.length })}</strong>
          <ol class="space-y-2">
            <For each={draft().items}>
              {(item) => (
                <li class="flex items-start gap-2">
                  <div class="min-w-0 flex-1 break-words">
                    <div class="font-mono text-(--fg-muted)">
                      {feedbackLocation(item)} {item.severity}
                    </div>
                    <Show when={item.code}>
                      <code class="block truncate">{item.code}</code>
                    </Show>
                    <p class="whitespace-pre-wrap">{item.text || t("Enter a line comment")}</p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    data-remove-feedback=""
                    onClick={() =>
                      props.feedback.change({
                        ...draft(),
                        items: draft().items.filter((i) => i.id !== item.id),
                      })
                    }
                  >
                    {t("Remove")}
                  </Button>
                </li>
              )}
            </For>
          </ol>
          <Textarea
            rows={2}
            class="w-full"
            data-feedback-note=""
            placeholder={t("Additional notes")}
            aria-label={t("Additional notes")}
            value={draft().note}
            onInput={(e) => props.feedback.change({ ...draft(), note: e.currentTarget.value })}
          />
          <div class="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              data-send-feedback=""
              disabled={!props.feedback.canSend || !ready()}
              onClick={() => props.feedback.send(prompt())}
            >
              {t("Send to Worker")}
            </Button>
            <Button
              size="sm"
              data-insert-feedback=""
              disabled={!ready()}
              onClick={() => props.feedback.insert(prompt())}
            >
              {t("Insert into chat")}
            </Button>
          </div>
        </div>
      </Card>
    </Show>
  );
}
