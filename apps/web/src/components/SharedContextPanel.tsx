import type {
  SharedContextDocName,
  SharedContextEntry,
  SharedContextEntryDocName,
  SharedContextProposal,
  SharedContextSection,
  SharedContextState,
  Thread,
} from "@anyprojects/contracts";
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

export const SHARED_CONTEXT_DOC_NAMES: readonly SharedContextDocName[] = [
  "goal",
  "architecture",
  "decisions",
  "discoveries",
];

export const SHARED_CONTEXT_DOC_LABELS: Record<SharedContextDocName, string> = {
  goal: "Goal",
  architecture: "Architecture",
  decisions: "Decisions",
  discoveries: "Discoveries",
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
    const text = body.normalize("NFKC").replace(/\s+/g, " ").trim();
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
  for (const entry of context.entries) consider(entry.docName, entry.id, entry.title, entry.body);
  return matches;
}

export function getContextEntriesByDoc(
  entries: readonly SharedContextEntry[],
  docName: SharedContextEntryDocName,
): readonly SharedContextEntry[] {
  return [...entries]
    .filter((entry) => entry.docName === docName)
    .sort((a, b) => a.createdAt - b.createdAt);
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

export interface ReplaceContextSectionInput {
  readonly docName: "goal" | "architecture";
  readonly sectionId: string;
  readonly heading: string;
  readonly body: string;
  readonly expectedVersion: number;
  readonly targetProjectId?: string | undefined;
  readonly isNewSection?: boolean | undefined;
}

export interface AppendContextEntryInput {
  readonly docName: SharedContextEntryDocName;
  readonly title: string;
  readonly body: string;
  readonly targetProjectId?: string | undefined;
}

export interface GoalDraftState {
  readonly editing: boolean;
  readonly heading: string;
  readonly body: string;
}

export interface ArchNewSectionDraftState {
  readonly open: boolean;
  readonly sectionId: string;
  readonly heading: string;
  readonly body: string;
}

export interface ArchEditSectionDraftState {
  readonly sectionId: string;
  readonly heading: string;
  readonly body: string;
}

export interface ContextEntryDraftState {
  readonly title: string;
  readonly body: string;
}

export const EMPTY_ARCH_NEW_SECTION_DRAFT: ArchNewSectionDraftState = {
  open: false,
  sectionId: "",
  heading: "",
  body: "",
};

export const EMPTY_CONTEXT_ENTRY_DRAFT: ContextEntryDraftState = {
  title: "",
  body: "",
};

export function buildContextEntryDraftKey(
  projectId: string,
  docName: SharedContextEntryDocName,
): string {
  return `${projectId}:${docName}`;
}

export function resolveGoalDraftForProject(
  draft: GoalDraftState | undefined,
  goalSections: readonly SharedContextSection[] | undefined,
): GoalDraftState {
  if (draft) {
    return draft;
  }
  const primary = goalSections?.[0];
  return {
    editing: false,
    heading: primary?.heading ?? "Project Goal",
    body: primary?.body ?? "",
  };
}

export function shouldClearGoalDraftOnAck(
  current: GoalDraftState | undefined,
  submitted: { readonly heading: string; readonly body: string },
): boolean {
  if (!current) {
    return false;
  }
  return current.heading === submitted.heading && current.body === submitted.body;
}

export function shouldClearArchNewSectionDraftOnAck(
  current: ArchNewSectionDraftState | undefined,
  submitted: { readonly sectionId: string; readonly heading: string; readonly body: string },
): boolean {
  if (!current) {
    return false;
  }
  return (
    current.sectionId === submitted.sectionId &&
    current.heading === submitted.heading &&
    current.body === submitted.body
  );
}

export function shouldClearArchEditSectionDraftOnAck(
  current: ArchEditSectionDraftState | undefined,
  submitted: { readonly sectionId: string; readonly heading: string; readonly body: string },
): boolean {
  if (!current) {
    return false;
  }
  return (
    current.sectionId === submitted.sectionId &&
    current.heading === submitted.heading &&
    current.body === submitted.body
  );
}

export function shouldClearContextEntryDraftOnAck(
  current: ContextEntryDraftState | undefined,
  submitted: ContextEntryDraftState,
): boolean {
  if (!current) {
    return false;
  }
  return current.title === submitted.title && current.body === submitted.body;
}

export function isGoalDraftDirty(
  draft: GoalDraftState | undefined,
  canonicalSections: readonly SharedContextSection[] | undefined,
): boolean {
  if (!draft) {
    return false;
  }
  const primary = canonicalSections?.[0];
  const canonicalHeading = primary?.heading ?? "Project Goal";
  const canonicalBody = primary?.body ?? "";
  return draft.heading !== canonicalHeading || draft.body !== canonicalBody;
}

export function isArchNewSectionDraftDirty(draft: ArchNewSectionDraftState | undefined): boolean {
  if (!draft) {
    return false;
  }
  return (
    draft.heading.trim().length > 0 ||
    draft.sectionId.trim().length > 0 ||
    draft.body.trim().length > 0
  );
}

export function isArchEditSectionDraftDirty(
  draft: ArchEditSectionDraftState | undefined,
  canonicalSections: readonly SharedContextSection[] | undefined,
): boolean {
  if (!draft) {
    return false;
  }
  const orig = canonicalSections?.find((s) => s.sectionId === draft.sectionId);
  if (!orig) {
    return draft.heading.trim().length > 0 || draft.body.trim().length > 0;
  }
  return draft.heading !== orig.heading || draft.body !== orig.body;
}

export function isContextEntryDraftDirty(draft: ContextEntryDraftState | undefined): boolean {
  if (!draft) {
    return false;
  }
  return draft.title.trim().length > 0 || draft.body.trim().length > 0;
}

export interface SharedContextPanelProps {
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

function slugifySectionId(heading: string): string {
  const slug = heading
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return slug.length > 0 ? slug : "section";
}

function proposalStatusClass(status: SharedContextProposal["status"]): string {
  switch (status) {
    case "pending":
      return "border-amber-500/35 bg-amber-500/15 text-amber-300";
    case "accepted":
      return "border-emerald-500/35 bg-emerald-500/15 text-emerald-300";
    case "rejected":
      return "border-rose-500/35 bg-rose-500/15 text-rose-300";
  }
}

function authorRoleBadgeClass(role: SharedContextEntry["authorRole"]): string {
  switch (role) {
    case "user":
      return "border-sky-500/35 bg-sky-500/15 text-sky-300";
    case "coordinator":
      return "border-amber-500/35 bg-amber-500/15 text-amber-300";
    case "worker":
      return "border-emerald-500/35 bg-emerald-500/15 text-emerald-300";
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
      heading: goalHeading().trim() || "Project Goal",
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
    if (!props.isConnected || !heading) {
      return;
    }
    const sectionId = newSectionIdDraft().trim() || slugifySectionId(heading);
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
    <section aria-label="Shared Context" class="space-y-3.5" ref={panel}>
      <div class="ap-context-search">
        <p title={props.projectName}>Goals and notes shared across project conversations.</p>
        <input
          type="search"
          aria-label="Search project context"
          placeholder="Search all project notes…"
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
              ? `${matches().length} ${matches().length === 1 ? "result" : "results"}`
              : "No matching notes"}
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
        <Show when={props.sharedContext.proposals.length}>
          <button
            type="button"
            class="ap-proposals"
            aria-expanded={props.reviewProposals}
            onClick={props.onToggleProposals}
          >
            <span>Suggested updates</span>
            <span class="ml-auto text-amber-200">
              {partitionedProposals().pending.length} pending
            </span>
            <span>{props.reviewProposals ? "Hide" : "Review"}</span>
          </button>
          <Show when={props.reviewProposals}>
            <section aria-label="Worker Proposals Queue" class="space-y-2">
              <Show
                when={partitionedProposals().pending.length > 0}
                fallback={
                  <div class="rounded-lg border border-dashed border-zinc-800 bg-zinc-900/30 px-3 py-2.5 text-center text-[11px] text-zinc-500">
                    No pending worker context proposals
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
                          class="rounded-xl border border-amber-500/35 bg-amber-950/15 p-2.5 space-y-2"
                        >
                          <div class="flex items-start justify-between gap-2">
                            <div class="min-w-0">
                              <div class="flex items-center gap-1.5">
                                <span class="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[9.5px] uppercase text-sky-300">
                                  {proposal.targetDoc}
                                </span>
                                <span class="truncate text-[11.5px] font-semibold text-zinc-100">
                                  {proposal.title}
                                </span>
                              </div>
                              <div class="mt-0.5 text-[10.5px] text-zinc-500">
                                From: {workerTitle()}
                              </div>
                            </div>
                            <span
                              class={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${proposalStatusClass(proposal.status)}`}
                            >
                              {proposal.status}
                            </span>
                          </div>

                          <p class="rounded-md border border-zinc-800/80 bg-zinc-950/80 px-2 py-1.5 text-[13px] leading-relaxed text-zinc-300 whitespace-pre-wrap break-words">
                            {proposal.body}
                          </p>

                          <div class="grid grid-cols-2 gap-1.5">
                            <button
                              type="button"
                              aria-label={`Accept proposal ${proposal.title}`}
                              disabled={!props.isConnected}
                              onClick={() => props.onReviewContextProposal(proposal.id, "accept")}
                              class="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11.5px] font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
                            >
                              Accept
                            </button>
                            <button
                              type="button"
                              aria-label={`Reject proposal ${proposal.title}`}
                              disabled={!props.isConnected}
                              onClick={() => props.onReviewContextProposal(proposal.id, "reject")}
                              class="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11.5px] font-semibold text-rose-200 transition-colors hover:bg-rose-500/25 disabled:opacity-50"
                            >
                              Reject
                            </button>
                          </div>
                        </article>
                      );
                    }}
                  </For>
                </div>
              </Show>

              <Show when={partitionedProposals().resolved.length > 0}>
                <div class="space-y-1">
                  <div class="px-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-600">
                    Reviewed Proposals
                  </div>
                  <For each={partitionedProposals().resolved.slice(0, 6)}>
                    {(proposal) => (
                      <div
                        data-proposal-id={proposal.id}
                        data-proposal-status={proposal.status}
                        class="flex items-center justify-between gap-2 rounded-lg border border-zinc-800/70 bg-zinc-900/40 px-2.5 py-1.5"
                      >
                        <div class="min-w-0">
                          <span class="mr-1.5 font-mono text-[9.5px] uppercase text-zinc-500">
                            {proposal.targetDoc}
                          </span>
                          <span class="truncate text-[11px] text-zinc-300">{proposal.title}</span>
                        </div>
                        <span
                          class={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${proposalStatusClass(proposal.status)}`}
                        >
                          {proposal.status}
                        </span>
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
          aria-label="Context Document Selector"
          class="grid grid-cols-2 gap-1 rounded-lg border border-zinc-800 bg-zinc-900/70 p-1"
        >
          <For each={SHARED_CONTEXT_DOC_NAMES}>
            {(docName) => {
              const active = () => selectedDoc() === docName;
              return (
                <button
                  type="button"
                  aria-pressed={active()}
                  title={`${SHARED_CONTEXT_DOC_LABELS[docName]} · revision ${props.sharedContext.docs[docName]?.version ?? 0}`}
                  onClick={() => setSelectedDoc(docName)}
                  class={`flex items-center justify-between rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                    active()
                      ? "bg-zinc-800 text-zinc-100 shadow-sm"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <span class="flex items-center gap-1.5">
                    <span>{SHARED_CONTEXT_DOC_LABELS[docName]}</span>
                    <Show when={hasUnsavedDraftForDoc(docName)}>
                      <span title="Unsaved draft" class="h-1.5 w-1.5 rounded-full bg-amber-400" />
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
              class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2.5"
            >
              <div class="flex items-center justify-between gap-2">
                <div>
                  <div class="text-sm font-semibold text-zinc-100">Project goal</div>
                </div>
                <button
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
                  class="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                >
                  {editingGoal() ? "Cancel" : "Edit Goal"}
                </button>
              </div>

              <Show
                when={editingGoal()}
                fallback={
                  <Show
                    when={(goalDoc()?.sections.length ?? 0) > 0}
                    fallback={
                      <div class="py-2 text-[13px] leading-relaxed text-zinc-400">
                        Set a goal to give the coordinator and workers a shared objective.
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
                            <div class="text-sm font-semibold text-zinc-100">{section.heading}</div>
                            <p class="text-[13px] leading-relaxed text-zinc-300 whitespace-pre-wrap break-words">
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
                  <input
                    type="text"
                    aria-label="Goal Heading"
                    placeholder="Goal heading"
                    value={goalHeading()}
                    onInput={(ev) =>
                      updateGoalDraft({
                        editing: true,
                        heading: ev.currentTarget.value,
                        body: goalBody(),
                      })
                    }
                    disabled={!props.isConnected}
                    class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11.5px] text-zinc-100 outline-none focus:border-sky-500 disabled:opacity-50"
                  />
                  <textarea
                    rows={4}
                    aria-label="Goal Document Body"
                    placeholder="Describe the canonical project goal and constraints…"
                    value={goalBody()}
                    onInput={(ev) =>
                      updateGoalDraft({
                        editing: true,
                        heading: goalHeading(),
                        body: ev.currentTarget.value,
                      })
                    }
                    disabled={!props.isConnected}
                    class="w-full resize-y rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1.5 text-[11.5px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
                  />
                  <button
                    type="submit"
                    disabled={!props.isConnected}
                    class="w-full rounded-lg bg-sky-600 px-3 py-1.5 text-[11.5px] font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
                  >
                    Save Goal
                  </button>
                </form>
              </Show>
            </div>
          </Match>

          {/* 2. Architecture Document (Optimistic-Locked Sections) */}
          <Match when={selectedDoc() === "architecture"}>
            <div class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <div>
                  <div class="text-sm font-semibold text-zinc-100">Architecture Sections</div>
                </div>
                <button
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
                  class="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                >
                  {addingArchSection() ? "Cancel" : "+ Section"}
                </button>
              </div>

              <Show when={addingArchSection() && activeProjectKey()} keyed>
                <form
                  onSubmit={handleAddArchSection}
                  class="rounded-lg border border-sky-500/35 bg-zinc-950/90 p-2.5 space-y-2"
                >
                  <input
                    type="text"
                    aria-label="New Section Heading"
                    placeholder="Section heading"
                    value={newSectionHeadingDraft()}
                    onInput={(ev) =>
                      updateArchNewDraft({
                        ...currentArchNewDraft(),
                        open: true,
                        heading: ev.currentTarget.value,
                      })
                    }
                    disabled={!props.isConnected}
                    class="w-full rounded border border-zinc-700/80 bg-zinc-900 px-2 py-1 text-[11.5px] text-zinc-100 placeholder-zinc-400 outline-none focus:border-sky-500"
                    required
                  />
                  {/* Seed the disclosure once per draft. Clearing the ID should leave it open. */}
                  <details
                    class="text-xs text-zinc-400"
                    ref={(details) => {
                      details.open = Boolean(untrack(newSectionIdDraft));
                    }}
                  >
                    <summary>Custom section ID (optional)</summary>
                    <input
                      type="text"
                      aria-label="New Section ID"
                      placeholder="section-id (optional)"
                      value={newSectionIdDraft()}
                      onInput={(ev) =>
                        updateArchNewDraft({
                          ...currentArchNewDraft(),
                          open: true,
                          sectionId: ev.currentTarget.value,
                        })
                      }
                      disabled={!props.isConnected}
                      class="w-full rounded border border-zinc-700/80 bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-300 placeholder-zinc-400 outline-none focus:border-sky-500"
                    />
                  </details>
                  <textarea
                    rows={3}
                    aria-label="New Section Body"
                    placeholder="Architecture details…"
                    value={newSectionBodyDraft()}
                    onInput={(ev) =>
                      updateArchNewDraft({
                        ...currentArchNewDraft(),
                        open: true,
                        body: ev.currentTarget.value,
                      })
                    }
                    disabled={!props.isConnected}
                    class="w-full resize-y rounded border border-zinc-700/80 bg-zinc-900 px-2 py-1.5 text-[11.5px] text-zinc-200 placeholder-zinc-400 outline-none focus:border-sky-500"
                  />
                  <button
                    type="submit"
                    disabled={!props.isConnected || newSectionHeadingDraft().trim().length === 0}
                    class="w-full rounded-lg bg-sky-600 px-3 py-1 text-[11.5px] font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
                  >
                    Save section
                  </button>
                </form>
              </Show>

              <Show
                when={(archDoc()?.sections.length ?? 0) > 0}
                fallback={
                  <div class="py-2 text-[13px] leading-relaxed text-zinc-400">
                    No architecture sections recorded yet.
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
                          class="rounded-lg border border-zinc-800/80 bg-zinc-950/70 p-2.5 space-y-1.5"
                        >
                          <Show
                            when={isEditing()}
                            fallback={
                              <>
                                <div class="flex items-start justify-between gap-2">
                                  <div class="min-w-0">
                                    <div class="text-sm font-semibold text-zinc-100">
                                      {section.heading}
                                    </div>
                                    <div class="font-mono text-[9.5px] text-zinc-500">
                                      #{section.sectionId}
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    aria-label={`Edit Section ${section.heading}`}
                                    disabled={!props.isConnected}
                                    onClick={() => startEditArchSection(section)}
                                    class="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10.5px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                                  >
                                    Edit
                                  </button>
                                </div>
                                <p class="text-[13px] leading-relaxed text-zinc-300 whitespace-pre-wrap break-words">
                                  {section.body}
                                </p>
                              </>
                            }
                          >
                            <form
                              onSubmit={(ev) => handleSaveArchSection(ev, section.sectionId)}
                              class="space-y-2"
                            >
                              <div class="flex items-center justify-between font-mono text-[10px] text-zinc-500">
                                <span>#{section.sectionId}</span>
                                <span>Editing revision {archDoc()?.version ?? 0}</span>
                              </div>
                              <input
                                type="text"
                                aria-label="Architecture Section Heading"
                                value={sectionHeadingDraft()}
                                onInput={(ev) =>
                                  updateArchEditDraft({
                                    sectionId: section.sectionId,
                                    heading: ev.currentTarget.value,
                                    body: sectionBodyDraft(),
                                  })
                                }
                                disabled={!props.isConnected}
                                class="w-full rounded border border-zinc-700/80 bg-zinc-900 px-2 py-1 text-[11.5px] text-zinc-100 outline-none focus:border-sky-500"
                                required
                              />
                              <textarea
                                rows={3}
                                aria-label="Architecture Section Body"
                                value={sectionBodyDraft()}
                                onInput={(ev) =>
                                  updateArchEditDraft({
                                    sectionId: section.sectionId,
                                    heading: sectionHeadingDraft(),
                                    body: ev.currentTarget.value,
                                  })
                                }
                                disabled={!props.isConnected}
                                class="w-full resize-y rounded border border-zinc-700/80 bg-zinc-900 px-2 py-1.5 text-[11.5px] text-zinc-200 outline-none focus:border-sky-500"
                              />
                              <div class="grid grid-cols-2 gap-1.5">
                                <button
                                  type="submit"
                                  disabled={
                                    !props.isConnected || sectionHeadingDraft().trim().length === 0
                                  }
                                  class="rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
                                >
                                  Save Section
                                </button>
                                <button
                                  type="button"
                                  onClick={() => updateArchEditDraft(null)}
                                  class="rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-700"
                                >
                                  Cancel
                                </button>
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
              const activeEntries = () =>
                activeEntryDoc() === "discoveries" ? discoveriesEntries() : decisionsEntries();

              return (
                <div class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-3">
                  <div class="flex items-center justify-between">
                    <span class="text-sm font-semibold text-zinc-100">
                      {SHARED_CONTEXT_DOC_LABELS[activeEntryDoc()]}
                    </span>
                    <span class="font-mono text-[10px] text-zinc-500">
                      {activeEntries().length} entries
                    </span>
                  </div>

                  <Show
                    when={activeEntries().length > 0}
                    fallback={
                      <div class="py-2 text-[13px] leading-relaxed text-zinc-400">
                        No entries recorded in {activeEntryDoc()} yet.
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
                              class="rounded-lg border border-zinc-800/80 bg-zinc-950/70 p-2.5 space-y-1.5"
                            >
                              <div class="flex items-start justify-between gap-2">
                                <span class="text-[11.5px] font-semibold text-zinc-100 break-words">
                                  {entry.title}
                                </span>
                                <span class="shrink-0 font-mono text-[9.5px] text-zinc-500">
                                  {new Date(entry.createdAt).toLocaleDateString()}
                                </span>
                              </div>
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span
                                  class={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${authorRoleBadgeClass(entry.authorRole)}`}
                                >
                                  {entry.authorRole}
                                </span>
                                <Show when={sourceThreadTitle()}>
                                  {(title) => (
                                    <span class="truncate font-mono text-[10px] text-zinc-500">
                                      {title()}
                                    </span>
                                  )}
                                </Show>
                              </div>
                              <p class="text-[13px] leading-relaxed text-zinc-300 whitespace-pre-wrap break-words">
                                {entry.body}
                              </p>
                            </article>
                          );
                        }}
                      </For>
                    </div>
                  </Show>

                  {/* Inline Append Entry Form */}
                  <form
                    onSubmit={(ev) => handleAppendEntry(ev, activeEntryDoc())}
                    class="border-t border-zinc-800/80 pt-2.5 space-y-2"
                  >
                    <div class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                      Add a note · Saved notes stay in the project history
                    </div>
                    <input
                      type="text"
                      aria-label="Context Entry Title"
                      placeholder={
                        activeEntryDoc() === "discoveries"
                          ? "New discovery title"
                          : "New decision title"
                      }
                      value={getEntryDraft(activeEntryDoc()).title}
                      onInput={(ev) =>
                        updateEntryDraft(activeEntryDoc(), {
                          title: ev.currentTarget.value,
                          body: getEntryDraft(activeEntryDoc()).body,
                        })
                      }
                      disabled={!props.isConnected}
                      class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11.5px] text-zinc-100 placeholder-zinc-400 outline-none focus:border-sky-500 disabled:opacity-50"
                      required
                    />
                    <textarea
                      rows={2}
                      aria-label="Context Entry Body"
                      placeholder="Record decision rationale or discovery notes…"
                      value={getEntryDraft(activeEntryDoc()).body}
                      onInput={(ev) =>
                        updateEntryDraft(activeEntryDoc(), {
                          title: getEntryDraft(activeEntryDoc()).title,
                          body: ev.currentTarget.value,
                        })
                      }
                      disabled={!props.isConnected}
                      class="w-full resize-none rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1.5 text-[11.5px] text-zinc-200 placeholder-zinc-400 outline-none focus:border-sky-500 disabled:opacity-50"
                      required
                    />
                    <button
                      type="submit"
                      disabled={
                        !props.isConnected ||
                        Boolean(props.pendingEntryDocs?.[activeEntryDoc()]) ||
                        getEntryDraft(activeEntryDoc()).title.trim().length === 0 ||
                        getEntryDraft(activeEntryDoc()).body.trim().length === 0
                      }
                      class="w-full rounded-lg bg-sky-600 px-3 py-1.5 text-[11.5px] font-semibold text-white transition-colors hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
                    >
                      {props.pendingEntryDocs?.[activeEntryDoc()] ? "Saving…" : "Save note"}
                    </button>
                  </form>
                </div>
              );
            })()}
          </Match>
        </Switch>
      </Show>
    </section>
  );
}
