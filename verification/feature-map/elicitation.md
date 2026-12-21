English | [日本語](./ja/elicitation.md)

# Agent Form Elicitations (`AskUserQuestion` / `request_user_input` / MCP Form)

Interactive form elicitation UI for ACP v1 `elicitation/create` (`mode: "form"`), supporting Claude Code `AskUserQuestion`, OpenAI Codex `request_user_input` / `request_user_input_async`, and MCP server form elicitations on human alignment turns (`chat`, interactive `/btw` & `/fork` outside `ExecutionPlan`, and `coordinator` human user turns).

## 1. Prompt Dock (`ElicitationPromptDock`)

Docked directly above the message composer in `ChatTimeline.tsx` whenever one or more pending `Elicitation` items exist on the selected thread (rendered FIFO by `createdAt`). Read the delivery mode from `data-elicitation-delivery`.

| Element | Stable Selector / ARIA | Behavior |
| --- | --- | --- |
| Prompt dock container | `section[aria-label="Agent question"][data-elicitation-dock]` | Exposes `data-elicitation-delivery="sync" \| "async"` and `data-elicitation-trust="trusted" \| "untrusted"`. While a `sync` elicitation is pending, composer prompt submission is blocked with `[data-composer-blocked="true"]` while **Stop Turn** remains enabled. |
| Multi-question stepper | `[role="tablist"][aria-label="Question steps"]`, `button[role="tab"][data-elicitation-step-tab]` | Shown when a form has 2+ primary questions (companion `question_<i>_custom` and `user_note` fields are paired inline with their parent question). Locale-independent checks use `button[data-elicitation-step-tab]`. |
| Choice option card | `fieldset[aria-label="<Question>"] button[data-elicitation-option]` | `aria-pressed="true" \| "false"` for single-select (`oneOf`/`enum`) and multi-select (`array`). Renders optional monospace `[data-elicitation-preview="true"]` code/snippet previews. Locale-independent checks use `button[data-elicitation-option]`, `aria-pressed`. |
| Custom `"Other…"` / `"Add a note"` | `button[data-elicitation-custom-toggle]`, `input[data-elicitation-custom-input]`, `input[data-elicitation-note-input]` | Pairs Claude `question_<i>_custom` (`custom_answer`) and Codex `user_note` fields inline without creating separate tabs. Locale-independent checks use `[data-elicitation-custom-toggle]`, `[data-elicitation-custom-input]`. |
| Primitive & secret inputs | `input[data-elicitation-input]`, `input[data-secret-field="true"]`, `button[aria-label="Show secret value" \| "Hide secret value"]` | Supports `string` (`email`, `uri`, `date`, `date-time`), `number`/`integer`, and `boolean`. Secret inputs default to `type="password"`, purge RAM drafts on submit/unmount, and persist only `"[REDACTED]"`. Locale-independent checks use `[data-elicitation-input]`, `[data-secret-field="true"]`. |
| Untrusted & supervisor notices | `[data-elicitation-untrusted-warning="true"]`, `[data-elicitation-supervisor-blocked="true"]`, `[data-elicitation-countdown="true"]` | Displays untrusted turn warning, remote `supervisor` read-only lock on free-form/secret/untrusted/dialog forms, and `autoResolutionAt` countdown. Locale-independent checks use `[data-elicitation-untrusted-warning]`, `[data-elicitation-supervisor-blocked]`. |
| Dock actions | `button[data-elicitation-action="accept" \| "decline" \| "cancel"]` | **Submit** (`accept`, `⌘+Enter` / `Ctrl+Enter`), **Skip** (`decline`), and **Cancel** (`cancel`) with in-flight duplicate submission lock. Locale-independent checks use `button[data-elicitation-action]`. |

## 2. Settled Summary & Cross-Thread Discovery

| Surface | Stable Selector / ARIA | Behavior |
| --- | --- | --- |
| Settled timeline card | `[data-settled-elicitation]` (`data-elicitation-status`, `data-elicitation-delivery-status`) | Attached under the matching `ToolCallCard` (or turn boundary). Masks secret answers as `[REDACTED]` (`[data-redacted="true"]`) and surfaces `[data-elicitation-delivery-notice="true"]` when `deliveryStatus` is `"failed"` or `"unconfirmed"`. |
| Cross-thread `NextAction` | `button.ap-approval[data-priority="question"]` | Shown above composer when another thread in the project has a pending elicitation; clicking switches to that thread and focuses `[data-elicitation-dock]`. |
| Inbox Decision card | `article[data-decision-card][data-decision-kind="question"] button[data-elicitation-jump]` | **Answer in thread** jumps to the target thread's `ElicitationPromptDock`; **Skip question** (`button[data-decision-option="decline"]`) delegates to `ResolveElicitation(action: "decline")`. Locale-independent checks use `[data-decision-kind="question"] button[data-elicitation-jump]`. |
