import type {
  ProjectRepository,
  SharedContextDocName,
  SharedContextEntry,
  SharedContextEntryDocName,
  SharedContextProposal,
  SharedContextSection,
  SharedContextState,
  Thread,
} from "@anyprojects/contracts";
import { contextHygiene } from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  Show,
  Switch,
  untrack,
} from "solid-js";
import { t as tr } from "../i18n/index.js";
import { revealInline } from "../motion.js";
import { InstructionFilesPanel, type RequestProjectInstructions } from "./InstructionFilesPanel.js";
import { type RuleDraftActions, RuleDraftCard } from "./RuleDraftCard.js";
import {
  type AppendContextEntryInput,
  type ArchEditSectionDraftState,
  type ArchNewSectionDraftState,
  buildContextEntryDraftKey,
  type ContextEntryDraftState,
  EMPTY_ARCH_NEW_SECTION_DRAFT,
  EMPTY_CONTEXT_ENTRY_DRAFT,
  type GoalDraftState,
  isArchEditSectionDraftDirty,
  isArchNewSectionDraftDirty,
  isContextEntryDraftDirty,
  isGoalDraftDirty,
  type ReplaceContextSectionInput,
  resolveGoalDraftForProject,
  unusedSectionId,
} from "./shared-context-drafts.js";
import { Badge, type BadgeProps, Button, Input, Textarea } from "./ui/index.js";

export {
  type AppendContextEntryInput,
  type ArchEditSectionDraftState,
  type ArchNewSectionDraftState,
  buildContextEntryDraftKey,
  type ContextEntryDraftState,
  EMPTY_ARCH_NEW_SECTION_DRAFT,
  EMPTY_CONTEXT_ENTRY_DRAFT,
  type GoalDraftState,
  isArchEditSectionDraftDirty,
  isArchNewSectionDraftDirty,
  isContextEntryDraftDirty,
  isGoalDraftDirty,
  type ReplaceContextSectionInput,
  type RuleDraftState,
  resolveGoalDraftForProject,
  shouldClearArchEditSectionDraftOnAck,
  shouldClearArchNewSectionDraftOnAck,
  shouldClearContextEntryDraftOnAck,
  shouldClearGoalDraftOnAck,
} from "./shared-context-drafts.js";

const WHITESPACE_RUN_RE = /\s+/g;

export const SHARED_CONTEXT_DOC_NAMES: readonly SharedContextDocName[] = [
  "goal",
  "architecture",
  "decisions",
  "discoveries",
];

export const SHARED_CONTEXT_DOC_LABELS: Record<SharedContextDocName, string> = {
  get goal() {
    return tr("Goal");
  },
  get architecture() {
    return tr("Architecture");
  },
  get decisions() {
    return tr("Context decisions");
  },
  get discoveries() {
    return tr("Context discoveries");
  },
};

interface ContextMatch {
  doc: SharedContextDocName;
  id: string;
  title: string;
  snippet: string;
}

/** Search published project context only. Drafts and pending suggestions are private to their editors. */
export function searchProjectContext(context: SharedContextState, query: string): ContextMatch[] {
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
  const needle = normalize(query.trim());
  if (!needle) return [];
  const matches: ContextMatch[] = [];
  function consider(doc: SharedContextDocName, id: string, title: string, body: string) {
    const text = body.normalize("NFKC").replace(WHITESPACE_RUN_RE, " ").trim();
    const folded = text.toLowerCase();
    // Preserve casing when case conversion keeps the same UTF-16 offsets.
    const line = folded.length === text.length ? text : folded;
    const offset = folded.indexOf(needle);
    if (offset < 0 && !normalize(title).includes(needle)) return;
    const start = Math.max(offset - 28, 0);
    matches.push({
      doc,
      id,
      title,
      snippet:
        (start ? "…" : "") +
        line.slice(start, start + 135) +
        (line.length > start + 135 ? "…" : ""),
    });
  }
  for (const doc of ["goal", "architecture"] as const) {
    for (const entry of context.docs[doc]?.sections ?? []) {
      consider(doc, entry.sectionId, entry.heading, entry.body);
    }
  }
  for (const entry of context.entries)
    if (entry.status !== "retired") consider(entry.docName, entry.id, entry.title, entry.body);
  return matches;
}

export function getContextEntriesByDoc(
  entries: readonly SharedContextEntry[],
  docName: SharedContextEntryDocName,
): readonly SharedContextEntry[] {
  const filtered = entries.filter(
    (entry) => entry.docName === docName && entry.status !== "retired",
  );
  if (filtered.length > 1) {
    filtered.sort((a, b) => a.createdAt - b.createdAt);
  }
  return filtered;
}

export function partitionContextProposals(proposals: readonly SharedContextProposal[]): {
  readonly pending: readonly SharedContextProposal[];
  readonly resolved: readonly SharedContextProposal[];
} {
  const pending: SharedContextProposal[] = [];
  const resolved: SharedContextProposal[] = [];
  for (const proposal of proposals) {
    if (proposal.status === "pending") {
      pending.push(proposal);
    } else {
      resolved.push(proposal);
    }
  }
  pending.sort((a, b) => a.createdAt - b.createdAt);
  resolved.sort((a, b) => b.createdAt - a.createdAt);
  return { pending, resolved };
}

export interface CurationActions {
  readonly pending: boolean;
  readonly canRequest: boolean;
  readonly request: () => void;
  readonly review: (proposalId: string, decision: "accept" | "reject") => void;
  readonly undo: (curationId: string) => void;
}
export interface SharedContextPanelProps {
  readonly curation?: CurationActions | undefined;
  readonly rule?: RuleDraftActions | undefined;
  readonly repositories?: readonly ProjectRepository[] | undefined;
  readonly requestInstructions?: RequestProjectInstructions | undefined;
  readonly projectId?: string | undefined;
  readonly projectName?: string | undefined;
  readonly sharedContext: SharedContextState;
  readonly reviewProposals: boolean;
  readonly visible?: boolean;
  readonly onToggleProposals: () => void;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly isConnected: boolean;
  readonly selectedDoc?: SharedContextDocName | undefined;
  readonly onSelectedDocChange?: ((doc: SharedContextDocName) => void) | undefined;
  readonly goalDraft?: GoalDraftState | undefined;
  readonly onGoalDraftChange?:
    | ((projectId: string, next: GoalDraftState | null) => void)
    | undefined;
  readonly archNewSectionDraft?: ArchNewSectionDraftState | undefined;
  readonly onArchNewSectionDraftChange?:
    | ((projectId: string, next: ArchNewSectionDraftState | null) => void)
    | undefined;
  readonly archEditSectionDraft?: ArchEditSectionDraftState | undefined;
  readonly onArchEditSectionDraftChange?:
    | ((projectId: string, next: ArchEditSectionDraftState | null) => void)
    | undefined;
  readonly entryDraftsByDoc?:
    | Readonly<Partial<Record<SharedContextEntryDocName, ContextEntryDraftState>>>
    | undefined;
  readonly pendingEntryDocs?:
    | Readonly<Partial<Record<SharedContextEntryDocName, boolean>>>
    | undefined;
  readonly onEntryDraftChange?:
    | ((
        projectId: string,
        docName: SharedContextEntryDocName,
        next: ContextEntryDraftState | null,
      ) => void)
    | undefined;
  readonly onUpdateGoalDocument: (
    sections: readonly SharedContextSection[],
    expectedVersion?: number,
    targetProjectId?: string,
  ) => void;
  readonly onReplaceContextSection: (input: ReplaceContextSectionInput) => void;
  readonly onAppendContextEntry: (input: AppendContextEntryInput) => void;
  readonly onReviewContextProposal: (proposalId: string, decision: "accept" | "reject") => void;
}

function proposalStatusTone(
  status: SharedContextProposal["status"],
): NonNullable<BadgeProps["tone"]> {
  switch (status) {
    case "pending":
      return "privileged";
    case "accepted":
      return "success";
    case "rejected":
      return "danger";
  }
}

function authorRoleTone(role: SharedContextEntry["authorRole"]): NonNullable<BadgeProps["tone"]> {
  switch (role) {
    case "user":
      return "accent";
    case "coordinator":
      return "privileged";
    case "worker":
      return "accent";
  }
}

export function SharedContextPanel(props: SharedContextPanelProps) {
  const [localSelectedDoc, setLocalSelectedDoc] = createSignal<SharedContextDocName>("goal");
  const selectedDoc = () => props.selectedDoc ?? localSelectedDoc();
  const setSelectedDoc = (doc: SharedContextDocName) => {
    if (props.onSelectedDocChange) {
      props.onSelectedDocChange(doc);
    } else {
      setLocalSelectedDoc(doc);
    }
  };

  // Local fallback drafts keyed by projectId / (projectId:docName) when parent does not lift state
  const [localGoalDraftsByProject, setLocalGoalDraftsByProject] = createSignal<
    Record<string, GoalDraftState>
  >({});
  const [localArchNewByProject, setLocalArchNewByProject] = createSignal<
    Record<string, ArchNewSectionDraftState>
  >({});
  const [localArchEditByProject, setLocalArchEditByProject] = createSignal<
    Record<string, ArchEditSectionDraftState>
  >({});
  const [localEntryDraftsByKey, setLocalEntryDraftsByKey] = createSignal<
    Record<string, ContextEntryDraftState>
  >({});

  const goalDoc = createMemo(() => props.sharedContext.docs.goal);
  const archDoc = createMemo(() => props.sharedContext.docs.architecture);

  const activeProjectKey = () => props.projectId ?? "";

  const currentGoalDraft = createMemo<GoalDraftState>(() => {
    const lifted = props.onGoalDraftChange ? props.goalDraft : undefined;
    const rawDraft = props.onGoalDraftChange
      ? lifted
      : localGoalDraftsByProject()[activeProjectKey()];
    return resolveGoalDraftForProject(rawDraft, goalDoc()?.sections);
  });

  const editingGoal = () => currentGoalDraft().editing;
  const goalHeading = () => currentGoalDraft().heading;
  const goalBody = () => currentGoalDraft().body;

  const updateGoalDraft = (next: GoalDraftState | null) => {
    const pid = activeProjectKey();
    if (props.onGoalDraftChange) {
      props.onGoalDraftChange(pid, next);
      return;
    }
    setLocalGoalDraftsByProject((prev) => {
      if (next === null) {
        if (!(pid in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[pid];
        return copy;
      }
      return { ...prev, [pid]: next };
    });
  };

  const currentArchNewDraft = createMemo<ArchNewSectionDraftState>(() => {
    const raw = props.onArchNewSectionDraftChange
      ? props.archNewSectionDraft
      : localArchNewByProject()[activeProjectKey()];
    return raw ?? EMPTY_ARCH_NEW_SECTION_DRAFT;
  });

  const addingArchSection = () => currentArchNewDraft().open;
  const newSectionIdDraft = () => currentArchNewDraft().sectionId;
  const newSectionHeadingDraft = () => currentArchNewDraft().heading;
  const newSectionBodyDraft = () => currentArchNewDraft().body;
  // 保存は同じ ID のセクションを置き換えるため、新規作成では使用中の ID を受け付けない。
  const newSectionIdTaken = () => {
    const id = newSectionIdDraft().trim();
    return id !== "" && (archDoc()?.sections ?? []).some((section) => section.sectionId === id);
  };

  const updateArchNewDraft = (next: ArchNewSectionDraftState | null) => {
    const pid = activeProjectKey();
    if (props.onArchNewSectionDraftChange) {
      props.onArchNewSectionDraftChange(pid, next);
      return;
    }
    setLocalArchNewByProject((prev) => {
      if (next === null) {
        if (!(pid in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[pid];
        return copy;
      }
      return { ...prev, [pid]: next };
    });
  };

  const currentArchEditDraft = createMemo<ArchEditSectionDraftState | undefined>(() =>
    props.onArchEditSectionDraftChange
      ? props.archEditSectionDraft
      : localArchEditByProject()[activeProjectKey()],
  );

  const editingSectionId = () => currentArchEditDraft()?.sectionId ?? null;
  const sectionHeadingDraft = () => currentArchEditDraft()?.heading ?? "";
  const sectionBodyDraft = () => currentArchEditDraft()?.body ?? "";

  const updateArchEditDraft = (next: ArchEditSectionDraftState | null) => {
    const pid = activeProjectKey();
    if (props.onArchEditSectionDraftChange) {
      props.onArchEditSectionDraftChange(pid, next);
      return;
    }
    setLocalArchEditByProject((prev) => {
      if (next === null) {
        if (!(pid in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[pid];
        return copy;
      }
      return { ...prev, [pid]: next };
    });
  };

  const getEntryDraft = (docName: SharedContextEntryDocName): ContextEntryDraftState => {
    if (props.onEntryDraftChange) {
      return props.entryDraftsByDoc?.[docName] ?? EMPTY_CONTEXT_ENTRY_DRAFT;
    }
    const key = buildContextEntryDraftKey(activeProjectKey(), docName);
    return localEntryDraftsByKey()[key] ?? EMPTY_CONTEXT_ENTRY_DRAFT;
  };

  const updateEntryDraft = (
    docName: SharedContextEntryDocName,
    next: ContextEntryDraftState | null,
  ) => {
    const pid = activeProjectKey();
    const normalized =
      next !== null && next.title.length === 0 && next.body.length === 0 ? null : next;
    if (props.onEntryDraftChange) {
      props.onEntryDraftChange(pid, docName, normalized);
      return;
    }
    const key = buildContextEntryDraftKey(pid, docName);
    setLocalEntryDraftsByKey((prev) => {
      if (normalized === null) {
        if (!(key in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: normalized };
    });
  };

  const hasUnsavedDraftForDoc = (docName: SharedContextDocName): boolean => {
    if (docName === "goal") {
      const rawGoal = props.onGoalDraftChange
        ? props.goalDraft
        : localGoalDraftsByProject()[activeProjectKey()];
      return isGoalDraftDirty(rawGoal, goalDoc()?.sections);
    }
    if (docName === "architecture") {
      return (
        isArchNewSectionDraftDirty(currentArchNewDraft()) ||
        isArchEditSectionDraftDirty(currentArchEditDraft(), archDoc()?.sections)
      );
    }
    return isContextEntryDraftDirty(getEntryDraft(docName));
  };

  const decisionsEntries = createMemo(() =>
    getContextEntriesByDoc(props.sharedContext.entries, "decisions"),
  );
  const discoveriesEntries = createMemo(() =>
    getContextEntriesByDoc(props.sharedContext.entries, "discoveries"),
  );

  const pendingCuration = createMemo(() =>
    props.sharedContext.curationProposals?.find((p) => p.status === "pending"),
  );
  const reversible = createMemo(() => {
    const latest = props.sharedContext.latestAppliedCuration;
    return latest?.revertedAtVersion === null ? latest : null;
  });
  const busy = () => !props.isConnected || !props.curation || props.curation.pending;
  const partitionedProposals = createMemo(() =>
    partitionContextProposals(props.sharedContext.proposals),
  );

  const handleSaveGoal = (ev: SubmitEvent) => {
    ev.preventDefault();
    if (!props.isConnected) {
      return;
    }
    const targetProjectId = props.projectId;
    const existingSections = goalDoc()?.sections ?? [];
    const primarySectionId = existingSections[0]?.sectionId ?? "goal-primary";
    const updatedPrimary: SharedContextSection = {
      sectionId: primarySectionId,
      heading: goalHeading().trim() || tr("Project Goal"),
      body: goalBody().trim(),
    };
    const nextSections: SharedContextSection[] =
      existingSections.length > 1
        ? [updatedPrimary, ...existingSections.slice(1)]
        : [updatedPrimary];

    props.onUpdateGoalDocument(nextSections, goalDoc()?.version, targetProjectId);
    // When parent lifts draft state, wait for server ack before clearing so failed saves keep the draft.
    if (!props.onGoalDraftChange) {
      updateGoalDraft(null);
    }
  };

  // 追記の反映前に編集を始めると、古い本文の保存で追記を消してしまう。
  const savingRuleTo = (sectionId: string) =>
    props.rule?.saving === true &&
    props.rule.draft?.destination === "architecture" &&
    props.rule.draft.sectionId === sectionId;

  const startEditArchSection = (section: SharedContextSection) => {
    if (addingArchSection()) {
      updateArchNewDraft({ ...currentArchNewDraft(), open: false });
    }
    updateArchEditDraft({
      sectionId: section.sectionId,
      heading: section.heading,
      body: section.body,
    });
  };

  const handleSaveArchSection = (ev: SubmitEvent, sectionId: string) => {
    ev.preventDefault();
    const heading = sectionHeadingDraft().trim();
    const body = sectionBodyDraft().trim();
    if (!props.isConnected || !heading) {
      return;
    }
    const expectedVersion = archDoc()?.version ?? 0;
    props.onReplaceContextSection({
      docName: "architecture",
      sectionId,
      heading,
      body,
      expectedVersion,
      targetProjectId: props.projectId,
      isNewSection: false,
    });
    if (!props.onArchEditSectionDraftChange) {
      updateArchEditDraft(null);
    }
  };

  const handleAddArchSection = (ev: SubmitEvent) => {
    ev.preventDefault();
    const heading = newSectionHeadingDraft().trim();
    const body = newSectionBodyDraft().trim();
    if (!props.isConnected || !heading || newSectionIdTaken()) {
      return;
    }
    const sectionId =
      newSectionIdDraft().trim() || unusedSectionId(heading, archDoc()?.sections ?? []);
    const expectedVersion = archDoc()?.version ?? 0;
    props.onReplaceContextSection({
      docName: "architecture",
      sectionId,
      heading,
      body,
      expectedVersion,
      targetProjectId: props.projectId,
      isNewSection: true,
    });
    if (!props.onArchNewSectionDraftChange) {
      updateArchNewDraft(null);
    }
  };

  const handleAppendEntry = (ev: SubmitEvent, docName: SharedContextEntryDocName) => {
    ev.preventDefault();
    if (props.pendingEntryDocs?.[docName]) {
      return;
    }
    const draft = getEntryDraft(docName);
    const title = draft.title.trim();
    const body = draft.body.trim();
    if (!props.isConnected || !title || !body) {
      return;
    }
    props.onAppendContextEntry({ docName, title, body, targetProjectId: props.projectId });
    if (!props.onEntryDraftChange) {
      updateEntryDraft(docName, null);
    }
  };

  let panel!: HTMLElement;
  let proposals: HTMLElement | undefined;
  const [query, setQuery] = createSignal("");
  createEffect(
    on([() => props.projectId, () => props.reviewProposals, selectedDoc, () => props.visible], () =>
      setQuery(""),
    ),
  );
  const matches = createMemo(() => searchProjectContext(props.sharedContext, query()));
  const selectMatch = (match: ContextMatch) => {
    setSelectedDoc(match.doc);
    setQuery("");
    if (props.reviewProposals) props.onToggleProposals();
    queueMicrotask(() => {
      const section = Array.from(panel.querySelectorAll<HTMLElement>("[data-context-hit]")).find(
        (el) => el.dataset.contextHit === match.id,
      );
      const node =
        section ??
        (match.doc === "goal" ? panel.querySelector<HTMLElement>("[data-goal-document]") : null);
      node?.focus({ preventScroll: true });
      node?.scrollIntoView({ block: "nearest" });
    });
  };
  return (
    <section aria-label={tr("Shared Context")} class="space-y-3.5" ref={panel}>
      <Show when={props.projectId && props.rule?.draft ? props.projectId : undefined} keyed>
        {(projectId) => (
          <Show when={props.rule}>
            {(rule) => (
              <Show when={rule().draft}>
                {(draft) => (
                  <RuleDraftCard
                    projectId={projectId}
                    draft={draft()}
                    actions={rule()}
                    architecture={archDoc()}
                    editingSectionId={editingSectionId()}
                    isConnected={props.isConnected}
                    onSaved={setSelectedDoc}
                  />
                )}
              </Show>
            )}
          </Show>
        )}
      </Show>
      <div class="ap-context-search">
        <p title={props.projectName}>
          {tr("Goals and notes shared across project conversations.")}
        </p>
        <Input
          type="search"
          aria-label={tr("Search project context")}
          placeholder={tr("Search all project notes…")}
          value={query()}
          onInput={(ev) => setQuery(ev.currentTarget.value)}
          onKeyDown={(ev) => {
            if (ev.key === "Escape" && query() && !ev.isComposing) {
              ev.preventDefault();
              setQuery("");
            }
          }}
        />
      </div>
      <Show when={query().trim()}>
        <div class="ap-context-hits">
          <p role="status">
            {matches().length
              ? tr(matches().length === 1 ? "{count} result" : "{count} results", {
                  count: matches().length,
                })
              : tr("No matching notes")}
          </p>
          <For each={matches()}>
            {(hit) => (
              <button type="button" onClick={() => selectMatch(hit)}>
                <span>{SHARED_CONTEXT_DOC_LABELS[hit.doc]}</span>
                <strong>{hit.title}</strong>
                <span>{hit.snippet}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={!query().trim()}>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <Button
            size="sm"
            type="button"
            data-curate-context-trigger
            disabled={busy() || !props.curation?.canRequest || !!pendingCuration()}
            onClick={() => props.curation?.request()}
            class="rounded-lg border border-(--border-strong) px-3 py-1.5 text-xs text-(--fg-default) hover:bg-(--bg-raised) disabled:opacity-50"
          >
            {tr("Review & Distill Context")}
          </Button>
          <Show when={contextHygiene(props.sharedContext.entries).recommended}>
            <span class="rounded bg-(--privileged-surface) px-2 py-1 text-xs text-(--privileged-fg)">
              {tr("Review recommended")}
            </span>
          </Show>
        </div>
        <Show when={pendingCuration()}>
          {(p) => (
            <article
              data-curation-proposal-id={p().id}
              data-curation-proposal-status="pending"
              class="space-y-2 rounded-xl border border-(--privileged-border) bg-(--bg-canvas) p-3 text-xs break-words"
            >
              <strong class="text-(--fg-default)">{p().summary}</strong>
              <For each={p().sectionUpserts}>
                {(section) => {
                  const before = () =>
                    props.sharedContext.docs.architecture?.sections.find(
                      (s) => s.sectionId === section.sectionId,
                    );
                  return (
                    <div class="space-y-1 rounded-lg bg-(--bg-well) p-2 whitespace-pre-wrap">
                      <span class="text-(--fg-muted)">
                        {SHARED_CONTEXT_DOC_LABELS.architecture} · {section.sectionId}
                      </span>
                      <Show when={before()}>
                        {(old) => (
                          <p class="text-(--fg-muted)">
                            {tr("Before")} · {old().heading}
                            {"\n"}
                            {old().body}
                          </p>
                        )}
                      </Show>
                      <p class="text-(--success-fg)">
                        {before() ? tr("After") : tr("New section")} · {section.heading}
                        {"\n"}
                        {section.body}
                      </p>
                    </div>
                  );
                }}
              </For>
              <Show when={p().entryRetirements.length}>
                <p class="text-(--fg-muted)">
                  {tr("To retire ({count})", { count: p().entryRetirements.length })}
                </p>
              </Show>
              <For each={p().entryRetirements}>
                {(item) => (
                  <Show when={props.sharedContext.entries.find((e) => e.id === item.entryId)}>
                    {(entry) => (
                      <p>
                        {SHARED_CONTEXT_DOC_LABELS[entry().docName]} · {entry().title} ·{" "}
                        {tr(item.reason)} {item.absorbedInto}
                      </p>
                    )}
                  </Show>
                )}
              </For>
              <div class="grid grid-cols-2 gap-2">
                <Button
                  size="sm"
                  type="button"
                  data-accept-curation
                  disabled={busy()}
                  onClick={() => props.curation?.review(p().id, "accept")}
                  class="rounded-lg bg-(--accent-surface) px-2 py-1.5 font-semibold text-(--fg-default) hover:bg-(--accent-surface) disabled:opacity-50"
                >
                  {tr("Accept curation")}
                </Button>
                <Button
                  size="sm"
                  type="button"
                  data-reject-curation
                  disabled={busy()}
                  onClick={() => props.curation?.review(p().id, "reject")}
                  class="rounded-lg border border-(--danger-border) py-1.5 text-(--danger-fg) hover:bg-(--danger-surface) disabled:opacity-50"
                >
                  {tr("Reject")}
                </Button>
              </div>
            </article>
          )}
        </Show>
        <Show when={reversible()}>
          {(record) => (
            <div class="flex items-center justify-between gap-2 rounded-lg border border-(--border-subtle) p-2 text-xs">
              <span class="min-w-0 break-words">{record().summary}</span>
              <Button
                size="sm"
                type="button"
                data-revert-curation
                disabled={busy()}
                onClick={() => props.curation?.undo(record().id)}
                class="shrink-0 rounded border border-(--border-strong) px-2 py-1 text-(--fg-default) disabled:opacity-50"
              >
                {tr("Undo")}
              </Button>
            </div>
          )}
        </Show>
        <Show when={props.sharedContext.proposals.length || pendingCuration()}>
          <Button
            size="sm"
            type="button"
            variant="ghost"
            class="min-w-0 h-auto py-1.5 whitespace-normal text-left ap-proposals"
            aria-expanded={props.reviewProposals}
            onClick={(ev) => {
              props.onToggleProposals();
              if (props.reviewProposals) revealInline(ev, proposals, ".ap-proposal-copy");
            }}
          >
            <span>{tr("Suggested updates")}</span>
            <span class="ml-auto text-(--privileged-fg)">
              {tr("{p0} pending", {
                p0: partitionedProposals().pending.length + (pendingCuration() ? 1 : 0),
              })}
            </span>
            <span>{props.reviewProposals ? tr("Hide") : tr("Review")}</span>
          </Button>
          <Show when={props.reviewProposals}>
            <section ref={proposals} aria-label={tr("Worker Proposals Queue")} class="space-y-2">
              <Show
                when={partitionedProposals().pending.length > 0}
                fallback={
                  <div class="ap-proposal-copy rounded-lg border border-dashed border-(--border-subtle) bg-(--bg-canvas) px-3 py-2.5 text-center text-xs text-(--fg-muted)">
                    {tr("No pending worker context proposals")}
                  </div>
                }
              >
                <div class="space-y-2">
                  <For each={partitionedProposals().pending}>
                    {(proposal) => {
                      const workerTitle = () =>
                        props.threads[proposal.workerThreadId]?.title ??
                        proposal.workerThreadId.slice(-6);
                      return (
                        <article
                          data-proposal-id={proposal.id}
                          data-proposal-status={proposal.status}
                          class="overflow-hidden rounded-xl border border-(--privileged-border) bg-(--privileged-surface) p-2.5 space-y-2"
                        >
                          <div class="ap-proposal-copy flex items-start justify-between gap-2">
                            <div class="min-w-0 flex-1">
                              <div class="flex min-w-0 items-center gap-1.5">
                                <span class="shrink-0 whitespace-nowrap rounded border border-(--border-strong) bg-(--bg-canvas) px-1.5 py-0.5 font-mono text-xs uppercase text-(--accent-fg)">
                                  {SHARED_CONTEXT_DOC_LABELS[proposal.targetDoc]}
                                </span>
                                <span
                                  class="min-w-0 flex-1 truncate text-xs font-semibold text-(--fg-default)"
                                  title={proposal.title}
                                >
                                  {proposal.title}
                                </span>
                              </div>
                              <div class="mt-0.5 truncate text-xs text-(--fg-muted)">
                                {tr("From: {p0}", { p0: workerTitle() })}
                              </div>
                            </div>
                            <Badge
                              tone={proposalStatusTone(proposal.status)}
                              class="shrink-0 whitespace-nowrap font-mono text-xs uppercase"
                            >
                              {tr(proposal.status)}
                            </Badge>
                          </div>

                          <p class="ap-proposal-copy rounded-md border border-(--border-subtle) bg-(--bg-well) px-2 py-1.5 text-xs leading-relaxed text-(--fg-default) whitespace-pre-wrap break-words">
                            {proposal.body}
                          </p>

                          <div class="grid grid-cols-2 gap-1.5">
                            <Button
                              size="sm"
                              type="button"
                              aria-label={tr("Accept proposal {p0}", { p0: proposal.title })}
                              disabled={!props.isConnected}
                              onClick={() => props.onReviewContextProposal(proposal.id, "accept")}
                              class="rounded-lg bg-(--accent-surface) px-2.5 py-1 text-xs font-semibold text-(--fg-default) transition-colors hover:bg-(--accent-surface) disabled:opacity-50"
                            >
                              {tr("Accept")}
                            </Button>
                            <Button
                              size="sm"
                              type="button"
                              aria-label={tr("Reject proposal {p0}", { p0: proposal.title })}
                              disabled={!props.isConnected}
                              onClick={() => props.onReviewContextProposal(proposal.id, "reject")}
                              class="rounded-lg border border-(--danger-border) bg-(--danger-surface) px-2.5 py-1 text-xs font-semibold text-(--danger-fg) transition-colors hover:bg-(--danger-surface) disabled:opacity-50"
                            >
                              {tr("Reject")}
                            </Button>
                          </div>
                        </article>
                      );
                    }}
                  </For>
                </div>
              </Show>

              <Show when={partitionedProposals().resolved.length > 0}>
                <div class="ap-proposal-copy space-y-1">
                  <div class="px-0.5 text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
                    {tr("Reviewed Proposals")}
                  </div>
                  <For each={partitionedProposals().resolved.slice(0, 6)}>
                    {(proposal) => (
                      <div
                        data-proposal-id={proposal.id}
                        data-proposal-status={proposal.status}
                        class="flex items-start justify-between gap-2.5 overflow-hidden rounded-lg border border-(--border-subtle) bg-(--bg-canvas) px-3 py-2"
                      >
                        <div class="min-w-0 flex-1 space-y-0.5">
                          <div class="font-mono text-xs uppercase text-(--fg-muted)">
                            {SHARED_CONTEXT_DOC_LABELS[proposal.targetDoc]}
                          </div>
                          <div
                            class="line-clamp-2 break-words text-xs leading-snug text-(--fg-default)"
                            title={proposal.title}
                          >
                            {proposal.title}
                          </div>
                        </div>
                        <Badge
                          tone={proposalStatusTone(proposal.status)}
                          class="shrink-0 whitespace-nowrap font-mono text-xs uppercase"
                        >
                          {tr(proposal.status)}
                        </Badge>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </section>
          </Show>
        </Show>

        {/* 4 Canonical Context Docs Selector */}
        <fieldset
          aria-label={tr("Context Document Selector")}
          class="ap-switch-track grid grid-cols-2 gap-1 rounded-lg border border-(--border-subtle) bg-(--bg-canvas) p-1"
          style={{
            "--column": SHARED_CONTEXT_DOC_NAMES.indexOf(selectedDoc()) % 2,
            "--row": Math.floor(SHARED_CONTEXT_DOC_NAMES.indexOf(selectedDoc()) / 2),
          }}
        >
          <For each={SHARED_CONTEXT_DOC_NAMES}>
            {(docName) => {
              const active = () => selectedDoc() === docName;
              return (
                <button
                  type="button"
                  aria-pressed={active()}
                  data-context-doc={docName}
                  title={tr("{p0} · revision {p1}", {
                    p0: SHARED_CONTEXT_DOC_LABELS[docName],
                    p1: props.sharedContext.docs[docName]?.version ?? 0,
                  })}
                  onClick={() => setSelectedDoc(docName)}
                  class={`flex items-center justify-between rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                    active()
                      ? "bg-(--bg-raised) text-(--fg-default) shadow-sm"
                      : "text-(--fg-muted) hover:text-(--fg-default)"
                  }`}
                >
                  <span class="flex items-center gap-1.5">
                    <span>{SHARED_CONTEXT_DOC_LABELS[docName]}</span>
                    <Show when={hasUnsavedDraftForDoc(docName)}>
                      <span
                        title={tr("Unsaved draft")}
                        class="h-1.5 w-1.5 rounded-full bg-(--privileged-fg)"
                      />
                    </Show>
                  </span>
                </button>
              );
            }}
          </For>
        </fieldset>

        {/* Document Content View */}
        <Switch>
          {/* 1. Goal Document (User-Editable) */}
          <Match when={selectedDoc() === "goal"}>
            <div
              data-goal-document="true"
              tabIndex={-1}
              class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-2.5"
            >
              <div class="flex items-center justify-between gap-2">
                <div>
                  <div class="text-sm font-semibold text-(--fg-default)">{tr("Project goal")}</div>
                </div>
                <Button
                  size="sm"
                  type="button"
                  disabled={!props.isConnected}
                  onClick={() => {
                    if (editingGoal()) {
                      updateGoalDraft(null);
                    } else {
                      const current = currentGoalDraft();
                      updateGoalDraft({
                        editing: true,
                        heading: current.heading,
                        body: current.body,
                      });
                    }
                  }}
                  class="rounded border border-(--border-strong) bg-(--bg-raised) px-2 py-0.5 text-xs font-medium text-(--fg-default) hover:bg-(--bg-raised) disabled:opacity-50"
                >
                  {editingGoal() ? tr("Cancel") : tr("Edit Goal")}
                </Button>
              </div>

              <Show
                when={editingGoal()}
                fallback={
                  <Show
                    when={(goalDoc()?.sections.length ?? 0) > 0}
                    fallback={
                      <div class="py-2 text-xs leading-relaxed text-(--fg-muted)">
                        {tr("Set a goal to give the coordinator and workers a shared objective.")}
                      </div>
                    }
                  >
                    <div class="space-y-2">
                      <For each={goalDoc()?.sections ?? []}>
                        {(section) => (
                          <div
                            data-context-hit={section.sectionId}
                            tabIndex={-1}
                            class="space-y-1 py-1"
                          >
                            <div class="text-sm font-semibold text-(--fg-default)">
                              {section.heading}
                            </div>
                            <p class="text-xs leading-relaxed text-(--fg-default) whitespace-pre-wrap break-words">
                              {section.body}
                            </p>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                }
              >
                <form onSubmit={handleSaveGoal} class="space-y-2">
                  <Input
                    type="text"
                    aria-label={tr("Goal Heading")}
                    placeholder={tr("Goal heading")}
                    value={goalHeading()}
                    onInput={(ev) =>
                      updateGoalDraft({
                        editing: true,
                        heading: ev.currentTarget.value,
                        body: goalBody(),
                      })
                    }
                    disabled={!props.isConnected}
                    class="w-full px-2 py-1"
                  />
                  <Textarea
                    rows={4}
                    aria-label={tr("Goal Document Body")}
                    placeholder={tr("Describe the canonical project goal and constraints…")}
                    value={goalBody()}
                    onInput={(ev) =>
                      updateGoalDraft({
                        editing: true,
                        heading: goalHeading(),
                        body: ev.currentTarget.value,
                      })
                    }
                    disabled={!props.isConnected}
                    class="w-full resize-y px-2 py-1.5"
                  />
                  <Button
                    size="sm"
                    type="submit"
                    disabled={!props.isConnected}
                    variant="primary"
                    class="min-w-0 h-auto py-1.5 whitespace-normal text-left w-full text-xs"
                  >
                    {tr("Save Goal")}
                  </Button>
                </form>
              </Show>
            </div>
          </Match>

          {/* 2. Architecture Document (Optimistic-Locked Sections) */}
          <Match when={selectedDoc() === "architecture"}>
            <div class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <div>
                  <div class="text-sm font-semibold text-(--fg-default)">
                    {tr("Architecture Sections")}
                  </div>
                </div>
                <Button
                  size="sm"
                  type="button"
                  disabled={!props.isConnected}
                  onClick={() => {
                    updateArchEditDraft(null);
                    const current = currentArchNewDraft();
                    if (current.open) {
                      updateArchNewDraft(null);
                    } else {
                      updateArchNewDraft({
                        ...current,
                        open: true,
                      });
                    }
                  }}
                  class="rounded border border-(--border-strong) bg-(--bg-raised) px-2 py-0.5 text-xs font-medium text-(--fg-default) hover:bg-(--bg-raised) disabled:opacity-50"
                >
                  {addingArchSection() ? tr("Cancel") : tr("+ Section")}
                </Button>
              </div>

              <Show when={addingArchSection() && activeProjectKey()} keyed>
                <form
                  onSubmit={handleAddArchSection}
                  class="rounded-lg border border-(--accent-border) bg-(--bg-well) p-2.5 space-y-2"
                >
                  <Input
                    type="text"
                    aria-label={tr("New Section Heading")}
                    placeholder={tr("Section heading")}
                    value={newSectionHeadingDraft()}
                    onInput={(ev) =>
                      updateArchNewDraft({
                        ...currentArchNewDraft(),
                        open: true,
                        heading: ev.currentTarget.value,
                      })
                    }
                    disabled={!props.isConnected}
                    class="w-full bg-(--bg-canvas) px-2 py-1 placeholder-(--fg-muted)"
                    required
                  />
                  {/* Seed the disclosure once per draft. Clearing the ID should leave it open. */}
                  <details
                    class="text-xs text-(--fg-muted)"
                    ref={(details) => {
                      details.open = Boolean(untrack(newSectionIdDraft));
                    }}
                  >
                    <summary>{tr("Custom section ID (optional)")}</summary>
                    <Input
                      type="text"
                      aria-label={tr("New Section ID")}
                      placeholder={tr("section-id (optional)")}
                      value={newSectionIdDraft()}
                      onInput={(ev) =>
                        updateArchNewDraft({
                          ...currentArchNewDraft(),
                          open: true,
                          sectionId: ev.currentTarget.value,
                        })
                      }
                      disabled={!props.isConnected}
                      aria-invalid={newSectionIdTaken()}
                      class="w-full bg-(--bg-canvas) px-2 py-1 font-mono placeholder-(--fg-muted)"
                    />
                  </details>
                  <Show when={newSectionIdTaken()}>
                    <p role="alert" class="text-xs text-(--privileged-fg)">
                      {tr("This section ID is already used. Enter another one or leave it blank.")}
                    </p>
                  </Show>
                  <Textarea
                    rows={3}
                    aria-label={tr("New Section Body")}
                    placeholder={tr("Architecture details…")}
                    value={newSectionBodyDraft()}
                    onInput={(ev) =>
                      updateArchNewDraft({
                        ...currentArchNewDraft(),
                        open: true,
                        body: ev.currentTarget.value,
                      })
                    }
                    disabled={!props.isConnected}
                    class="w-full resize-y bg-(--bg-canvas) px-2 py-1.5 placeholder-(--fg-muted)"
                  />
                  <Button
                    size="sm"
                    type="submit"
                    disabled={
                      !props.isConnected ||
                      newSectionHeadingDraft().trim().length === 0 ||
                      newSectionIdTaken()
                    }
                    variant="primary"
                    class="min-w-0 h-auto py-1.5 whitespace-normal text-left w-full text-xs"
                  >
                    {tr("Save section")}
                  </Button>
                </form>
              </Show>

              <Show
                when={(archDoc()?.sections.length ?? 0) > 0}
                fallback={
                  <div class="py-2 text-xs leading-relaxed text-(--fg-muted)">
                    {tr("No architecture sections recorded yet.")}
                  </div>
                }
              >
                <div class="space-y-2">
                  <For each={archDoc()?.sections ?? []}>
                    {(section) => {
                      const isEditing = () => editingSectionId() === section.sectionId;
                      return (
                        <div
                          data-section-id={section.sectionId}
                          data-context-hit={section.sectionId}
                          tabIndex={-1}
                          class="rounded-lg border border-(--border-subtle) bg-(--bg-well) p-2.5 space-y-1.5"
                        >
                          <Show
                            when={isEditing()}
                            fallback={
                              <>
                                <div class="flex items-start justify-between gap-2">
                                  <div class="min-w-0">
                                    <div class="text-sm font-semibold text-(--fg-default)">
                                      {section.heading}
                                    </div>
                                    <div class="font-mono text-xs text-(--fg-muted)">
                                      #{section.sectionId}
                                    </div>
                                  </div>
                                  <Button
                                    size="sm"
                                    type="button"
                                    aria-label={tr("Edit Section {p0}", { p0: section.heading })}
                                    disabled={!props.isConnected || savingRuleTo(section.sectionId)}
                                    onClick={() => startEditArchSection(section)}
                                    class="shrink-0 rounded border border-(--border-strong) bg-(--bg-canvas) px-2 py-0.5 text-xs text-(--fg-default) hover:bg-(--bg-raised) disabled:opacity-50"
                                  >
                                    {tr("Edit")}
                                  </Button>
                                </div>
                                <p class="text-xs leading-relaxed text-(--fg-default) whitespace-pre-wrap break-words">
                                  {section.body}
                                </p>
                              </>
                            }
                          >
                            <form
                              onSubmit={(ev) => handleSaveArchSection(ev, section.sectionId)}
                              class="space-y-2"
                            >
                              <div class="flex items-center justify-between font-mono text-xs text-(--fg-muted)">
                                <span>#{section.sectionId}</span>
                                <span>
                                  {tr("Editing revision {p0}", { p0: archDoc()?.version ?? 0 })}
                                </span>
                              </div>
                              <Input
                                type="text"
                                aria-label={tr("Architecture Section Heading")}
                                value={sectionHeadingDraft()}
                                onInput={(ev) =>
                                  updateArchEditDraft({
                                    sectionId: section.sectionId,
                                    heading: ev.currentTarget.value,
                                    body: sectionBodyDraft(),
                                  })
                                }
                                disabled={!props.isConnected}
                                class="w-full bg-(--bg-canvas) px-2 py-1"
                                required
                              />
                              <Textarea
                                rows={3}
                                aria-label={tr("Architecture Section Body")}
                                value={sectionBodyDraft()}
                                onInput={(ev) =>
                                  updateArchEditDraft({
                                    sectionId: section.sectionId,
                                    heading: sectionHeadingDraft(),
                                    body: ev.currentTarget.value,
                                  })
                                }
                                disabled={!props.isConnected}
                                class="w-full resize-y bg-(--bg-canvas) px-2 py-1.5"
                              />
                              <div class="grid grid-cols-2 gap-1.5">
                                <Button
                                  size="sm"
                                  type="submit"
                                  disabled={
                                    !props.isConnected || sectionHeadingDraft().trim().length === 0
                                  }
                                  variant="primary"
                                  class="min-w-0 h-auto py-1.5 whitespace-normal text-left text-xs"
                                >
                                  {tr("Save Section")}
                                </Button>
                                <Button
                                  size="sm"
                                  type="button"
                                  onClick={() => updateArchEditDraft(null)}
                                  class="rounded-lg border border-(--border-strong) bg-(--bg-raised) px-2.5 py-1 text-xs text-(--fg-default) hover:bg-(--bg-raised)"
                                >
                                  {tr("Cancel")}
                                </Button>
                              </div>
                            </form>
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </div>
          </Match>

          {/* 3 & 4. Decisions & Discoveries (Append-Only Chronological Logs) */}
          <Match when={selectedDoc() === "decisions" || selectedDoc() === "discoveries"}>
            {(() => {
              const activeEntryDoc = (): SharedContextEntryDocName =>
                selectedDoc() === "discoveries" ? "discoveries" : "decisions";
              const retired = createMemo(() =>
                props.sharedContext.entries.filter(
                  (e) => e.docName === activeEntryDoc() && e.status === "retired",
                ),
              );
              const activeEntries = () =>
                activeEntryDoc() === "discoveries" ? discoveriesEntries() : decisionsEntries();

              return (
                <div class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-3">
                  <div class="flex items-center justify-between">
                    <span class="text-sm font-semibold text-(--fg-default)">
                      {SHARED_CONTEXT_DOC_LABELS[activeEntryDoc()]}
                    </span>
                    <span class="font-mono text-xs text-(--fg-muted)">
                      {tr(activeEntries().length === 1 ? "{count} entry" : "{count} entries", {
                        count: activeEntries().length,
                      })}
                    </span>
                  </div>

                  <Show
                    when={activeEntries().length > 0}
                    fallback={
                      <div class="py-2 text-xs leading-relaxed text-(--fg-muted)">
                        {tr("No entries recorded in {p0} yet.", {
                          p0: SHARED_CONTEXT_DOC_LABELS[activeEntryDoc()],
                        })}
                      </div>
                    }
                  >
                    <div class="space-y-2">
                      <For each={activeEntries()}>
                        {(entry) => {
                          const sourceThreadTitle = () =>
                            entry.sourceThreadId
                              ? (props.threads[entry.sourceThreadId]?.title ??
                                entry.sourceThreadId.slice(-6))
                              : null;
                          return (
                            <article
                              data-context-entry-id={entry.id}
                              data-context-hit={entry.id}
                              tabIndex={-1}
                              class="rounded-lg border border-(--border-subtle) bg-(--bg-well) p-2.5 space-y-1.5"
                            >
                              <div class="flex items-start justify-between gap-2">
                                <span class="text-xs font-semibold text-(--fg-default) break-words">
                                  {entry.title}
                                </span>
                                <span class="shrink-0 font-mono text-xs text-(--fg-muted)">
                                  {new Date(entry.createdAt).toLocaleDateString()}
                                </span>
                              </div>
                              <div class="flex flex-wrap items-center gap-1.5">
                                <Badge
                                  tone={authorRoleTone(entry.authorRole)}
                                  class="font-mono text-xs uppercase"
                                >
                                  {tr(entry.authorRole)}
                                </Badge>
                                <Show when={sourceThreadTitle()}>
                                  {(title) => (
                                    <span
                                      class="min-w-0 max-w-full truncate font-mono text-xs text-(--fg-muted)"
                                      title={title()}
                                    >
                                      {title()}
                                    </span>
                                  )}
                                </Show>
                              </div>
                              <p class="text-xs leading-relaxed text-(--fg-default) whitespace-pre-wrap break-words">
                                {entry.body}
                              </p>
                            </article>
                          );
                        }}
                      </For>
                    </div>
                  </Show>

                  <Show when={retired().length}>
                    <details class="space-y-2 text-xs text-(--fg-muted)">
                      <summary data-toggle-retired-entries class="cursor-pointer">
                        {tr("Retired ({count})", { count: retired().length })}
                      </summary>
                      <For each={retired()}>
                        {(entry) => (
                          <article class="space-y-1 rounded-lg border border-(--border-subtle) p-2 break-words">
                            <strong>{entry.title}</strong>
                            <div>
                              <Show when={entry.retiredReason}>
                                {(reason) => (
                                  <span class="mr-2 rounded bg-(--bg-raised) px-1.5 py-0.5">
                                    {tr(reason())}
                                  </span>
                                )}
                              </Show>
                              <code class="break-all">{entry.absorbedInto}</code>
                            </div>
                            <p class="whitespace-pre-wrap break-words">{entry.body}</p>
                          </article>
                        )}
                      </For>
                    </details>
                  </Show>
                  {/* Inline Append Entry Form */}
                  <form
                    onSubmit={(ev) => handleAppendEntry(ev, activeEntryDoc())}
                    class="border-t border-(--border-subtle) pt-2.5 space-y-2"
                  >
                    <div class="text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
                      {tr("Add a note · Saved notes stay in the project history")}
                    </div>
                    <Input
                      type="text"
                      aria-label={tr("Context Entry Title")}
                      placeholder={
                        activeEntryDoc() === "discoveries"
                          ? tr("New discovery title")
                          : tr("New decision title")
                      }
                      value={getEntryDraft(activeEntryDoc()).title}
                      onInput={(ev) =>
                        updateEntryDraft(activeEntryDoc(), {
                          title: ev.currentTarget.value,
                          body: getEntryDraft(activeEntryDoc()).body,
                        })
                      }
                      disabled={!props.isConnected}
                      class="w-full px-2 py-1 placeholder-(--fg-muted)"
                      required
                    />
                    <Textarea
                      rows={2}
                      aria-label={tr("Context Entry Body")}
                      placeholder={tr("Record decision rationale or discovery notes…")}
                      value={getEntryDraft(activeEntryDoc()).body}
                      onInput={(ev) =>
                        updateEntryDraft(activeEntryDoc(), {
                          title: getEntryDraft(activeEntryDoc()).title,
                          body: ev.currentTarget.value,
                        })
                      }
                      disabled={!props.isConnected}
                      class="w-full resize-none px-2 py-1.5 placeholder-(--fg-muted)"
                      required
                    />
                    <Button
                      size="sm"
                      type="submit"
                      disabled={
                        !props.isConnected ||
                        Boolean(props.pendingEntryDocs?.[activeEntryDoc()]) ||
                        getEntryDraft(activeEntryDoc()).title.trim().length === 0 ||
                        getEntryDraft(activeEntryDoc()).body.trim().length === 0
                      }
                      variant="primary"
                      class="min-w-0 h-auto py-1.5 whitespace-normal text-left w-full text-xs"
                    >
                      {props.pendingEntryDocs?.[activeEntryDoc()] ? tr("Saving…") : tr("Save note")}
                    </Button>
                  </form>
                </div>
              );
            })()}
          </Match>
        </Switch>
        <Show when={props.requestInstructions}>
          {(request) => (
            <Show when={props.projectId}>
              {(projectId) => (
                <InstructionFilesPanel
                  projectId={projectId()}
                  repositories={props.repositories ?? []}
                  isConnected={props.isConnected}
                  request={request()}
                />
              )}
            </Show>
          )}
        </Show>
      </Show>
    </section>
  );
}
