import type { DbReader } from "./connection.js";
import {
  DEFAULT_SHARED_CONTEXT_ARCH_CHAR_BUDGET,
  DEFAULT_SHARED_CONTEXT_DECISIONS_CHAR_BUDGET,
  type SharedContextAuthorRole,
  type SharedContextCurationProposal,
  type SharedContextCurationRecord,
  type SharedContextDoc,
  type SharedContextDocName,
  type SharedContextEntry,
  type SharedContextEntryDocName,
  type SharedContextProposal,
  type SharedContextSection,
  type SharedContextState,
} from "./contracts.js";
import {
  parseSharedContextSections,
  type RawSharedContextDocRow,
  type RawSharedContextEntryRow,
  type RawSharedContextProposalRow,
} from "./row-mappers.js";
import type { SharedContextEntryRow, SharedContextPromptSummary } from "./types.js";

function clipContext(text: string, limit: number) {
  return text.slice(0, Math.max(0, limit)).replace(/[\uD800-\uDBFF]$/u, "");
}

function budgetDecisions(entries: readonly SharedContextEntryRow[], delta = false) {
  const selected: string[] = [];
  let remaining = DEFAULT_SHARED_CONTEXT_DECISIONS_CHAR_BUDGET;
  for (const e of [...entries].reverse()) {
    const line = delta
      ? `- [decisions v${e.versionAdded}] ${e.title}: ${e.body}`
      : `- [v${e.versionAdded} id:${e.id}] ${e.title}: ${e.body}`;
    if (line.length > remaining) {
      if (!selected.length) {
        const suffix = '… [truncated; read_shared_context({ docName: "decisions" })]';
        selected.push(clipContext(line, remaining - suffix.length) + suffix);
      }
      break;
    }
    remaining -= line.length + 1;
    selected.push(line);
  }
  const omitted = entries.length - selected.length;
  selected.reverse();
  if (omitted) {
    const labels = entries
      .slice(Math.max(0, omitted - 3), omitted)
      .map((e) => `${clipContext(e.title, 48)} [${clipContext(e.id, 40)}]`)
      .join(", ")
      .replace(/\s+/g, " ");
    selected.push(
      `(… +${omitted} decisions omitted: ${labels} — call read_shared_context({ docName: "decisions" }) for full history)`,
    );
  }
  return selected.join("\n");
}

export function readAllSharedContexts(
  db: DbReader,
  projectIds: readonly string[],
): Record<string, SharedContextState> {
  if (projectIds.length === 0) {
    return {};
  }
  const docsByProject: Record<string, Partial<Record<SharedContextDocName, SharedContextDoc>>> = {};
  const entriesByProject: Record<string, SharedContextEntry[]> = {};
  const proposalsByProject: Record<string, SharedContextProposal[]> = {};
  const fallbackVersionByProject: Record<string, number> = {};

  for (const pid of projectIds) {
    docsByProject[pid] = {};
    entriesByProject[pid] = [];
    proposalsByProject[pid] = [];
    fallbackVersionByProject[pid] = 0;
  }

  const docRows = db
    .prepareRead(`SELECT * FROM shared_context_docs ORDER BY project_id ASC, doc_name ASC`)
    .all() as RawSharedContextDocRow[];
  for (const row of docRows) {
    const docs = docsByProject[row.project_id];
    if (!docs) {
      continue;
    }
    const docName = row.doc_name as SharedContextDocName;
    docs[docName] = {
      projectId: row.project_id,
      docName,
      version: row.version,
      sections: parseSharedContextSections(row.sections_json),
      updatedAt: row.updated_at,
    };
    if (row.version > (fallbackVersionByProject[row.project_id] ?? 0)) {
      fallbackVersionByProject[row.project_id] = row.version;
    }
  }

  const entryRows = db
    .prepareRead(
      `SELECT * FROM shared_context_entries ORDER BY project_id ASC, version_added ASC, created_at ASC`,
    )
    .all() as RawSharedContextEntryRow[];
  for (const row of entryRows) {
    const entries = entriesByProject[row.project_id];
    if (!entries) {
      continue;
    }
    if (row.version_added > (fallbackVersionByProject[row.project_id] ?? 0)) {
      fallbackVersionByProject[row.project_id] = row.version_added;
    }
    entries.push({
      id: row.id,
      projectId: row.project_id,
      docName: row.doc_name as SharedContextEntryDocName,
      authorRole: row.author_role as SharedContextAuthorRole,
      sourceThreadId: row.source_thread_id,
      title: row.title,
      body: row.body,
      versionAdded: row.version_added,
      status: row.status,
      retiredReason: row.retired_reason ?? null,
      absorbedInto: row.absorbed_into,
      retiredAtVersion: row.retired_at_version,
      createdAt: row.created_at,
    });
  }

  const proposalRows = db
    .prepareRead(`SELECT * FROM shared_context_proposals ORDER BY project_id ASC, created_at ASC`)
    .all() as RawSharedContextProposalRow[];
  for (const row of proposalRows) {
    const proposals = proposalsByProject[row.project_id];
    if (!proposals) {
      continue;
    }
    proposals.push({
      id: row.id,
      projectId: row.project_id,
      workerThreadId: row.worker_thread_id,
      targetDoc: row.target_doc,
      title: row.title,
      body: row.body,
      status: row.status,
      createdAt: row.created_at,
    });
  }

  const out: Record<string, SharedContextState> = {};
  for (const pid of projectIds) {
    const { eventOverallVersion, lastRewriteVersion } = readLatestSharedContextEventVersion(
      db,
      pid,
    );
    out[pid] = {
      lastRewriteVersion,
      ...readCurations(db, pid),
      docs: docsByProject[pid] ?? {},
      entries: entriesByProject[pid] ?? [],
      proposals: proposalsByProject[pid] ?? [],
      overallVersion: Math.max(fallbackVersionByProject[pid] ?? 0, eventOverallVersion),
    };
  }
  return out;
}

function readCurations(db: DbReader, projectId: string) {
  const proposals = db
    .prepareRead(
      `SELECT proposal_json FROM shared_context_curations WHERE project_id = ?
       ORDER BY json_extract(proposal_json, '$.createdAt') ASC, rowid ASC`,
    )
    .all(projectId) as { proposal_json: string }[];
  const latest = db
    .prepareRead(
      `SELECT record_json FROM shared_context_curations
       WHERE project_id = ? AND applied_version IS NOT NULL
       ORDER BY applied_version DESC, rowid DESC LIMIT 1`,
    )
    .get(projectId) as { record_json: string } | undefined;
  return {
    curationProposals: proposals.map(
      (row) => JSON.parse(row.proposal_json) as SharedContextCurationProposal,
    ),
    latestAppliedCuration: latest
      ? (JSON.parse(latest.record_json) as SharedContextCurationRecord)
      : null,
  };
}

function readLatestSharedContextEventVersion(db: DbReader, projectId: string) {
  // 種別ごとの末尾だけを複合インデックスで取得する。
  const stmt = db.prepareRead(
    "SELECT json_extract(payload_json,'$.overallVersion') AS version FROM event_log WHERE event_type=? AND project_id=? ORDER BY seq DESC LIMIT 1",
  );
  const latest = (type: string) =>
    (stmt.get(type, projectId) as { version: number } | undefined)?.version ?? 0;
  const lastRewriteVersion = Math.max(
    latest("SharedContextDocUpdated"),
    latest("SharedContextCurated"),
    latest("SharedContextCurationReverted"),
  );
  return {
    lastRewriteVersion,
    eventOverallVersion: Math.max(lastRewriteVersion, latest("SharedContextEntryAppended")),
  };
}

export function readSharedContextImpl(db: DbReader, projectId: string): SharedContextState {
  const docRows = db
    .prepareRead(`SELECT * FROM shared_context_docs WHERE project_id = ? ORDER BY doc_name ASC`)
    .all(projectId) as RawSharedContextDocRow[];

  const entryRows = db
    .prepareRead(
      `SELECT * FROM shared_context_entries WHERE project_id = ? ORDER BY version_added ASC, created_at ASC`,
    )
    .all(projectId) as RawSharedContextEntryRow[];

  const proposalRows = db
    .prepareRead(
      `SELECT * FROM shared_context_proposals WHERE project_id = ? ORDER BY created_at ASC`,
    )
    .all(projectId) as RawSharedContextProposalRow[];

  const docs: Partial<Record<SharedContextDocName, SharedContextDoc>> = {};
  let fallbackVersion = 0;

  for (const row of docRows) {
    const docName = row.doc_name as SharedContextDocName;
    docs[docName] = {
      projectId: row.project_id,
      docName,
      version: row.version,
      sections: parseSharedContextSections(row.sections_json),
      updatedAt: row.updated_at,
    };
    if (row.version > fallbackVersion) {
      fallbackVersion = row.version;
    }
  }

  const entries: SharedContextEntry[] = entryRows.map((row) => {
    if (row.version_added > fallbackVersion) {
      fallbackVersion = row.version_added;
    }
    return {
      id: row.id,
      projectId: row.project_id,
      docName: row.doc_name as SharedContextEntryDocName,
      authorRole: row.author_role as SharedContextAuthorRole,
      sourceThreadId: row.source_thread_id,
      title: row.title,
      body: row.body,
      versionAdded: row.version_added,
      status: row.status,
      retiredReason: row.retired_reason ?? null,
      absorbedInto: row.absorbed_into,
      retiredAtVersion: row.retired_at_version,
      createdAt: row.created_at,
    };
  });

  const proposals: SharedContextProposal[] = proposalRows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    workerThreadId: row.worker_thread_id,
    targetDoc: row.target_doc,
    title: row.title,
    body: row.body,
    status: row.status,
    createdAt: row.created_at,
  }));

  const { lastRewriteVersion, eventOverallVersion } = readLatestSharedContextEventVersion(
    db,
    projectId,
  );
  return {
    lastRewriteVersion,
    ...readCurations(db, projectId),
    docs,
    entries,
    proposals,
    overallVersion: Math.max(fallbackVersion, eventOverallVersion),
  };
}

export function readSharedContextStateImpl(
  db: DbReader,
  projectId: string,
): SharedContextPromptSummary {
  const docRows = db
    .prepareRead(
      `SELECT doc_name, version, sections_json FROM shared_context_docs WHERE project_id = ?`,
    )
    .all(projectId) as Array<{ doc_name: string; version: number; sections_json: string }>;

  const entryRows = db
    .prepareRead(
      `SELECT id, doc_name, title, body, version_added
       FROM shared_context_entries
       WHERE project_id = ? AND doc_name='decisions' AND status='active'
       ORDER BY version_added ASC, created_at ASC`,
    )
    .all(projectId) as Array<{
    id: string;
    doc_name: string;
    title: string;
    body: string;
    version_added: number;
  }>;

  let fallbackVersion = 0;
  const sectionsByDoc: Partial<Record<"goal" | "architecture", SharedContextSection[]>> = {};
  for (const row of docRows) {
    if (row.version > fallbackVersion) {
      fallbackVersion = row.version;
    }
    if (row.doc_name === "goal" || row.doc_name === "architecture") {
      sectionsByDoc[row.doc_name] = parseSharedContextSections(row.sections_json);
    }
  }

  const parts: string[] = [];
  for (const docName of ["goal", "architecture"] as const) {
    const sections = sectionsByDoc[docName];
    if (sections && sections.length > 0) {
      parts.push(`### ${docName}`);
      let remaining = docName === "goal" ? Infinity : DEFAULT_SHARED_CONTEXT_ARCH_CHAR_BUDGET;
      for (const [i, sec] of sections.entries()) {
        const text = [sec.heading ? `#### ${sec.heading}` : "", sec.body]
          .filter(Boolean)
          .join("\n");
        if (text.length > remaining) {
          if (remaining > 0) parts.push(`${clipContext(text, remaining - 1)}…`);
          parts.push(
            `(… +${sections.length - i} architecture sections omitted — call read_shared_context({ docName: "architecture" }) for full text)`,
          );
          break;
        }
        parts.push(text);
        remaining -= text.length + 1;
      }
    }
  }
  const entries = entryRows.map((e): SharedContextEntryRow => {
    fallbackVersion = Math.max(fallbackVersion, e.version_added);
    return {
      id: e.id,
      docName: "decisions",
      title: e.title,
      body: e.body,
      versionAdded: e.version_added,
    };
  });
  if (entries.length) parts.push("### decisions", budgetDecisions(entries));
  const { eventOverallVersion, lastRewriteVersion } = readLatestSharedContextEventVersion(
    db,
    projectId,
  );
  return {
    lastRewriteVersion,
    architectureSections: sectionsByDoc.architecture?.length ?? 0,
    hasPendingCuration: !!db
      .prepareRead(
        "SELECT 1 FROM shared_context_curations WHERE project_id=? AND status='pending' LIMIT 1",
      )
      .get(projectId),
    version: Math.max(fallbackVersion, eventOverallVersion),
    snapshotText: parts.length ? parts.join("\n") : null,
    entries,
  };
}

export function readSharedContextDelta(
  db: DbReader,
  projectId: string,
  sinceVersion: number,
  throughVersion: number,
): string | null {
  const entries = db
    .prepareRead(`SELECT id,doc_name AS docName,version_added AS versionAdded,title,body FROM shared_context_entries
   WHERE project_id=? AND doc_name='decisions' AND status='active' AND version_added>? AND version_added<=?
   ORDER BY version_added,created_at`)
    .all(projectId, sinceVersion, throughVersion) as SharedContextEntryRow[];
  return entries.length ? budgetDecisions(entries, true) : null;
}
