import type {
  Command,
  CoordinatorInboxItem,
  DomainEvent,
  OutboxEffect,
  SharedContextCurationProposal,
  SharedContextCurationRecord,
  SharedContextDoc,
  SharedContextDocName,
  SharedContextEntry,
  SharedContextProposal,
  SharedContextSection,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildBlockingScope,
  emitResolveDecisionEvent,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { finalizeDecision } from "./apply-events.js";
import { findPrimaryCoordinatorThread, getSharedContext } from "./state-helpers.js";
import { countPendingInboxForThread, findCoalescableInboxIds } from "./subscriptions.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

export function decideContextCuration(
  state: OrchestratorState,
  command: Extract<
    Command,
    { type: "ProposeContextCuration" | "ReviewContextCuration" | "RevertContextCuration" }
  >,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { projectId } = command;
  if (!state.projects[projectId]) throw new OrchestratorError("NOT_FOUND", "Project not found");
  const shared = getSharedContext(state, projectId);
  const proposals = shared.curationProposals ?? [];
  const arch = shared.docs.architecture;
  const archVersion = arch?.version ?? 0;
  const sections = new Map((arch?.sections ?? []).map((s) => [s.sectionId, s]));
  const snapshotSections = (upserts: readonly SharedContextSection[]) =>
    upserts.map(({ sectionId }) => ({ sectionId, previous: sections.get(sectionId) ?? null }));
  const base = {
    projectId,
    repoId: null,
    aggregateKind: "context",
    aggregateId: projectId,
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
  } as const;
  const emitProposal = (proposal: SharedContextCurationProposal) => {
    events.push({
      ...base,
      eventId: ctx.nextId(),
      eventType: "SharedContextCurationProposalUpserted",
      payload: { proposal },
    });
  };
  const byId = new Map(shared.entries.map((e) => [e.id, e]));
  function requireActive(id: string) {
    const entry = byId.get(id);
    if (!entry || entry.status === "retired")
      throw new OrchestratorError("VERSION_CONFLICT", `Entry missing or already retired: ${id}`);
    return entry;
  }
  if (command.type === "ProposeContextCuration") {
    const { proposalId, summary, sectionUpserts, entryRetirements, proposerThreadId } = command;
    if (proposals.some((p) => p.id === proposalId))
      throw new OrchestratorError("ALREADY_EXISTS", "Curation proposal ID already exists");
    if (command.expectedArchVersion !== undefined && command.expectedArchVersion !== archVersion)
      throw new OrchestratorError("VERSION_CONFLICT", "Architecture version conflict", {
        currentVersion: archVersion,
        currentDoc: arch ?? { projectId, docName: "architecture", version: 0, sections: [] },
      });
    if (
      !summary.trim() ||
      !(sectionUpserts.length + entryRetirements.length) ||
      new Set(sectionUpserts.map((s) => s.sectionId)).size !== sectionUpserts.length ||
      new Set(entryRetirements.map((r) => r.entryId)).size !== entryRetirements.length ||
      sectionUpserts.some((s) => !s.sectionId.trim() || !s.heading.trim() || !s.body.trim()) ||
      entryRetirements.some(
        (r) => !["absorbed", "superseded", "implemented", "obsolete"].includes(r.reason),
      )
    )
      throw new OrchestratorError("INVALID_STATE", "Invalid or duplicate curation operations");
    for (const r of entryRetirements) requireActive(r.entryId);
    for (const prior of proposals) {
      if (prior.status === "pending")
        emitProposal({ ...prior, status: "rejected", resolvedAt: ctx.now });
    }
    emitProposal({
      id: proposalId,
      projectId,
      proposerThreadId,
      baseVersion: shared.overallVersion,
      expectedArchVersion: archVersion,
      expectedSections: snapshotSections(sectionUpserts),
      summary,
      sectionUpserts,
      entryRetirements,
      status: "pending",
      createdAt: ctx.now,
    });
    return finalizeDecision(state, events, outboxEffects);
  }
  const overallVersion = shared.overallVersion + 1;
  let proposal: SharedContextCurationProposal;
  let record: SharedContextCurationRecord;
  let entries: SharedContextEntry[];
  if (command.type === "ReviewContextCuration") {
    const pending = proposals.find((p) => p.id === command.proposalId && p.status === "pending");
    if (!pending) throw new OrchestratorError("VERSION_CONFLICT", "Curation is no longer pending");
    if (command.decision === "reject") {
      emitProposal({ ...pending, status: "rejected", resolvedAt: ctx.now });
      return finalizeDecision(state, events, outboxEffects);
    }
    const conflict =
      pending.expectedSections?.some(({ sectionId, previous }) => {
        const current = sections.get(sectionId);
        return previous === null
          ? current !== undefined
          : !current ||
              current.heading !== previous.heading ||
              current.body !== previous.body ||
              current.curationId !== previous.curationId;
      }) ??
      (pending.sectionUpserts.length > 0 && pending.expectedArchVersion !== archVersion);
    if (conflict)
      throw new OrchestratorError("VERSION_CONFLICT", "Architecture changed since proposal");
    const id = ctx.nextId();
    proposal = { ...pending, status: "accepted", resolvedAt: ctx.now, appliedCurationId: id };
    const previousEntries = pending.entryRetirements.map((r) => requireActive(r.entryId));
    record = {
      id,
      proposalId: pending.id,
      createdAt: ctx.now,
      overallVersion,
      summary: pending.summary,
      revertedAtVersion: null,
      inverseOps: {
        previousSections: snapshotSections(pending.sectionUpserts),
        previousEntries,
      },
    };
    for (const s of pending.sectionUpserts) sections.set(s.sectionId, { ...s, curationId: id });
    entries = pending.entryRetirements.map((r) => ({
      ...requireActive(r.entryId),
      status: "retired",
      retiredReason: r.reason,
      absorbedInto: r.absorbedInto ?? null,
      retiredAtVersion: overallVersion,
    }));
  } else {
    const latest = shared.latestAppliedCuration;
    const applied = proposals.find((p) => p.appliedCurationId === command.curationId);
    if (
      !applied ||
      !latest ||
      latest.id !== command.curationId ||
      latest.revertedAtVersion !== null
    )
      throw new OrchestratorError("VERSION_CONFLICT", "Curation is no longer reversible");
    proposal = applied;
    record = { ...latest, revertedAtVersion: overallVersion };
    for (const s of applied.sectionUpserts) {
      const current = sections.get(s.sectionId);
      if (
        current?.curationId !== latest.id ||
        current.heading !== s.heading ||
        current.body !== s.body
      )
        throw new OrchestratorError(
          "VERSION_CONFLICT",
          `Architecture section changed since curation: ${s.sectionId}`,
        );
    }
    for (const { sectionId, previous } of latest.inverseOps.previousSections) {
      if (previous) sections.set(sectionId, previous);
      else sections.delete(sectionId);
    }
    entries = latest.inverseOps.previousEntries.map((e) => {
      if (byId.get(e.id)?.retiredAtVersion !== latest.overallVersion)
        throw new OrchestratorError("VERSION_CONFLICT", "Retirement changed since curation");
      return {
        ...e,
        status: "active",
        retiredReason: null,
        absorbedInto: null,
        retiredAtVersion: null,
      };
    });
  }
  const architecture: SharedContextDoc | null = proposal.sectionUpserts.length
    ? {
        projectId,
        docName: "architecture",
        version: archVersion + 1,
        sections: [...sections.values()],
        updatedAt: ctx.now,
      }
    : null;
  const payload = { proposal, record, architecture, entries, overallVersion };
  const eventId = ctx.nextId();
  events.push(
    command.type === "ReviewContextCuration"
      ? { ...base, eventId, eventType: "SharedContextCurated", payload }
      : { ...base, eventId, eventType: "SharedContextCurationReverted", payload },
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideUpdateGoalDocument(
  state: OrchestratorState,
  command: Extract<Command, { type: "UpdateGoalDocument" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const shared = getSharedContext(state, command.projectId);
  const existingDoc = shared.docs.goal;
  const currentVersion = existingDoc?.version ?? 0;
  if (command.expectedVersion !== undefined && command.expectedVersion !== currentVersion) {
    throw new OrchestratorError(
      "VERSION_CONFLICT",
      `Version conflict on goal: expected ${command.expectedVersion}, current is ${currentVersion}`,
      {
        docName: "goal",
        expectedVersion: command.expectedVersion,
        currentVersion,
        currentDoc: existingDoc ?? {
          projectId: command.projectId,
          docName: "goal",
          version: 0,
          sections: [],
        },
      },
    );
  }
  const nextDoc: SharedContextDoc = {
    projectId: command.projectId,
    docName: "goal",
    version: currentVersion + 1,
    sections: [...command.sections],
    updatedAt: ctx.now,
  };
  const overallVersion = shared.overallVersion + 1;
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "context",
    aggregateId: `${command.projectId}:goal`,
    eventType: "SharedContextDocUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { doc: nextDoc, overallVersion },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideAppendContextEntry(
  state: OrchestratorState,
  command: Extract<Command, { type: "AppendContextEntry" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const shared = getSharedContext(state, command.projectId);
  const docVersion = (shared.docs[command.docName]?.version ?? 0) + 1;
  const overallVersion = shared.overallVersion + 1;
  const entry: SharedContextEntry = {
    id: command.entryId,
    projectId: command.projectId,
    docName: command.docName,
    authorRole: command.authorRole,
    sourceThreadId: command.sourceThreadId ?? null,
    title: command.title,
    body: command.body,
    versionAdded: overallVersion,
    createdAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "context",
    aggregateId: entry.id,
    eventType: "SharedContextEntryAppended",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { entry, docVersion, overallVersion },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideReplaceContextSection(
  state: OrchestratorState,
  command: Extract<Command, { type: "ReplaceContextSection" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  // Invariant: `goal` is user-only; reject Coordinator or Worker writes.
  if (command.docName === "goal" && command.actorRole && command.actorRole !== "user") {
    throw new OrchestratorError(
      "FORBIDDEN",
      `Document "goal" is user-only and cannot be modified by role "${command.actorRole}"`,
    );
  }
  const shared = getSharedContext(state, command.projectId);
  const existingDoc = shared.docs[command.docName];
  const currentVersion = existingDoc?.version ?? 0;
  if (command.expectedVersion !== currentVersion) {
    throw new OrchestratorError(
      "VERSION_CONFLICT",
      `Version conflict on ${command.docName}: expected ${command.expectedVersion}, current is ${currentVersion}`,
      {
        docName: command.docName,
        expectedVersion: command.expectedVersion,
        currentVersion,
        currentDoc: existingDoc ?? {
          projectId: command.projectId,
          docName: command.docName,
          version: 0,
          sections: [],
        },
      },
    );
  }
  const existingSections = existingDoc?.sections ?? [];
  const nextSection: SharedContextSection = {
    sectionId: command.sectionId,
    heading: command.heading,
    body: command.body,
  };
  const foundIdx = existingSections.findIndex((s) => s.sectionId === command.sectionId);
  const nextSections =
    foundIdx >= 0
      ? existingSections.map((s, idx) => (idx === foundIdx ? nextSection : s))
      : [...existingSections, nextSection];
  const nextDoc: SharedContextDoc = {
    projectId: command.projectId,
    docName: command.docName,
    version: currentVersion + 1,
    sections: nextSections,
    updatedAt: ctx.now,
  };
  const overallVersion = shared.overallVersion + 1;
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "context",
    aggregateId: `${command.projectId}:${command.docName}`,
    eventType: "SharedContextDocUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { doc: nextDoc, overallVersion },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideProposeContextUpdate(
  state: OrchestratorState,
  command: Extract<Command, { type: "ProposeContextUpdate" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const worker = state.threads[command.workerThreadId];
  if (!worker || worker.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Worker thread ${command.workerThreadId} not found in project ${command.projectId}`,
    );
  }
  if (worker.readOnly === true) {
    throw new OrchestratorError("FORBIDDEN", "Read-only threads cannot propose context updates");
  }
  const proposalTrust =
    command.trustLevel === "untrusted"
      ? "untrusted"
      : resolveThreadTrustLevel(state, command.workerThreadId);
  const proposal: SharedContextProposal = {
    id: command.proposalId,
    projectId: command.projectId,
    workerThreadId: command.workerThreadId,
    targetDoc: command.targetDoc,
    title: command.title,
    body: command.body,
    status: "pending",
    createdAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "context",
    aggregateId: proposal.id,
    eventType: "SharedContextProposalUpserted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { proposal },
  });
  emitUpsertDecisionEvent(
    ctx,
    {
      id: `decision:ctx:${proposal.id}`,
      projectId: command.projectId,
      threadId: command.workerThreadId,
      kind: "context_proposal",
      status: "pending",
      trustLevel: proposalTrust,
      sourceRefId: proposal.id,
      riskLevel: "low",
      reason: "shared_context_proposal",
      question: `Accept context proposal "${proposal.title}" into ${proposal.targetDoc}?`,
      options: [
        { id: "accept", label: "Accept", riskLevel: "low", action: "accept" },
        { id: "reject", label: "Reject", riskLevel: "low", action: "reject" },
      ],
      recommendedOptionId: "accept",
      evidence: { summary: proposal.body.slice(0, 200) },
      blockingScope: buildBlockingScope(state, command.projectId, []),
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: ctx.now,
      resolvedAt: null,
    },
    events,
  );

  const coord = findPrimaryCoordinatorThread(state, command.projectId);
  if (coord) {
    const supersededItemIds = findCoalescableInboxIds(
      state,
      coord.id,
      "context_proposal",
      proposal.id,
    );
    const supersededSet = new Set(supersededItemIds);
    const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
    const inboxItem: CoordinatorInboxItem = {
      id: ctx.nextId(),
      projectId: command.projectId,
      threadId: coord.id,
      kind: "context_proposal",
      refId: proposal.id,
      refRev: 1,
      wakes: true,
      trustLevel: proposalTrust,
      status: "pending",
      deliveredTurnId: null,
      createdSeq: 0,
      summary: `Context proposal for ${proposal.targetDoc}: ${proposal.title}`,
    };
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "thread",
      aggregateId: coord.id,
      eventType: "InboxItemEnqueued",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { item: inboxItem, supersededItemIds, pendingCount },
    });
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideReviewContextProposal(
  state: OrchestratorState,
  command: Extract<Command, { type: "ReviewContextProposal" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const shared = getSharedContext(state, command.projectId);
  const proposal = shared.proposals.find((p) => p.id === command.proposalId);
  if (!proposal) {
    throw new OrchestratorError("NOT_FOUND", `Context proposal ${command.proposalId} not found`);
  }
  if (proposal.status !== "pending") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Context proposal ${proposal.id} is already ${proposal.status}`,
    );
  }
  const pendingCtxDec = findPendingDecisionBySourceRef(state, "context_proposal", proposal.id);
  if (command.decision === "accept" && (command.reviewerRole ?? "user") !== "user") {
    // 提案時の信頼度と、その後の Worker の履歴の両方を確認する。
    if (
      pendingCtxDec?.trustLevel === "untrusted" ||
      resolveThreadTrustLevel(state, proposal.workerThreadId) === "untrusted"
    ) {
      throw new OrchestratorError(
        "FORBIDDEN",
        "Proposals from untrusted workers require human acceptance in the UI",
      );
    }
    if (proposal.targetDoc === "architecture") {
      throw new OrchestratorError(
        "FORBIDDEN",
        "Architecture proposals require human acceptance in the UI",
      );
    }
  }
  const updatedProposal: SharedContextProposal = {
    ...proposal,
    status: command.decision === "accept" ? "accepted" : "rejected",
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "context",
    aggregateId: updatedProposal.id,
    eventType: "SharedContextProposalUpserted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { proposal: updatedProposal },
  });
  if (pendingCtxDec) {
    emitResolveDecisionEvent(
      ctx,
      pendingCtxDec,
      command.decision === "accept" ? "accept" : "reject",
      null,
      false,
      events,
    );
  }

  if (command.decision === "accept") {
    const overallVersion = shared.overallVersion + 1;
    if (proposal.targetDoc === "decisions" || proposal.targetDoc === "discoveries") {
      const docVersion = (shared.docs[proposal.targetDoc]?.version ?? 0) + 1;
      const entry: SharedContextEntry = {
        id: command.entryId ?? ctx.nextId(),
        projectId: command.projectId,
        docName: proposal.targetDoc,
        authorRole: command.reviewerRole ?? "coordinator",
        sourceThreadId: proposal.workerThreadId,
        title: proposal.title,
        body: proposal.body,
        versionAdded: overallVersion,
        createdAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "context",
        aggregateId: entry.id,
        eventType: "SharedContextEntryAppended",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { entry, docVersion, overallVersion },
      });
    } else {
      const existingDoc = shared.docs.architecture;
      const currentVersion = existingDoc?.version ?? 0;
      const sectionId = command.sectionId ?? `proposal-${proposal.id}`;
      const existingSections = existingDoc?.sections ?? [];
      const nextSection: SharedContextSection = {
        sectionId,
        heading: proposal.title,
        body: proposal.body,
      };
      const foundIdx = existingSections.findIndex((s) => s.sectionId === sectionId);
      const nextSections =
        foundIdx >= 0
          ? existingSections.map((s, idx) => (idx === foundIdx ? nextSection : s))
          : [...existingSections, nextSection];
      const nextDoc: SharedContextDoc = {
        projectId: command.projectId,
        docName: "architecture" as SharedContextDocName,
        version: currentVersion + 1,
        sections: nextSections,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "context",
        aggregateId: `${command.projectId}:architecture`,
        eventType: "SharedContextDocUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { doc: nextDoc, overallVersion },
      });
    }
  }
  return finalizeDecision(state, events, outboxEffects);
}
