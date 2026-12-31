import { Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { Button } from "./ui/index.js";

export interface Quote {
  readonly text: string;
  readonly sourceTitle?: string;
}

export function selectionText(text: string) {
  return Array.from(text.trim().replace(/\s+/gu, " ")).slice(0, 400).join("").trimEnd();
}

export function quotedPrompt(quote: Quote, draft: string) {
  const title = quote.sourceTitle ? `[${selectionText(quote.sourceTitle)}] ` : "";
  return `> ${title}${selectionText(quote.text)}\n\n${draft.trim() || tr("Explain this part in more detail.")}`;
}

export function AskSelection(props: { text: string; ask: (text: string) => void }) {
  return (
    <Show when={props.text}>
      <div class="ap-selection">
        <span dir="auto" class="min-w-0 flex-1 truncate">
          {props.text}
        </span>
        <Button
          class="shrink-0"
          size="sm"
          data-ask-selection="true"
          onPointerDown={(ev) => ev.preventDefault()}
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => props.ask(props.text)}
        >
          {tr("Ask about this")}
        </Button>
      </div>
    </Show>
  );
}
