#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const STATECHART_BIN = path.join(REPO_ROOT, "tools", "statechart", "statechart");
const OUT_ROOT = path.join(__dirname, "out");

const ALLOWED_STANDARD_AXIOMS = new Set(["propext", "Quot.sound", "Classical.choice"]);

const COMMITTED_ARTIFACTS = ["lemmas.mmd", "proof.mmd", "report.md"];
const SUPPORTED_LEAN = "v4.34.1";

const LEAN_RELEASE_ASSETS = {
  darwin_aarch64: {
    filename: "lean-4.34.1-darwin_aarch64.zip",
    sha256: "9019fcd34e93fddf0ecf9d40d28f05a86ba563ac3b701a9c5116ce1c96379360",
  },
  darwin_x86_64: {
    filename: "lean-4.34.1-darwin.zip",
    sha256: "60b45c76003a4561fb66d7ec2003569006d255d2860179445e56d3e2a029090e",
  },
  linux_x86_64: {
    filename: "lean-4.34.1-linux.zip",
    sha256: "3013aba02bb8bf31b1cf8c9d956d60fb95bb1c10920dfe91abcaa59cb461ddac",
  },
  linux_aarch64: {
    filename: "lean-4.34.1-linux_aarch64.zip",
    sha256: "b4bcf1d79f1b5859c04625058d3707701d87a65815f7f0686a1f14df821954c5",
  },
};

const PRIMARY_TARGETS = [
  {
    id: "group-isolation",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.groupIsolationAndDispatch_invariants",
    view: "GroupIsolationAndDispatch.view.mjs",
  },
  {
    id: "space-safety",
    file: "SpaceSafetyInvariants.lean",
    theorem: "SpaceSafety.spaceSafety_invariants",
    view: "SpaceSafetyInvariants.view.mjs",
  },
  {
    id: "stream-sync",
    file: "StreamSyncInvariants.lean",
    theorem: "StreamSync.streamSync_invariants",
    view: "StreamSyncInvariants.view.mjs",
  },
  {
    id: "turn-contract",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.turnContractAndSafety_invariants",
    view: "TurnContractAndSafety.view.mjs",
  },
  {
    id: "circuit-arena",
    file: "CircuitBreakerAndArena.lean",
    theorem: "CircuitArena.circuitBreakerAndArena_invariants",
    view: "CircuitBreakerAndArena.view.mjs",
  },
  {
    id: "evidence-decision",
    file: "EvidenceAndDecisionSafety.lean",
    theorem: "EvidenceDecision.evidenceAndDecisionSafety_invariants",
    view: "EvidenceAndDecisionSafety.view.mjs",
  },
  {
    id: "fanin-routing",
    file: "VerifiedFanInAndRouting.lean",
    theorem: "VerifiedFanIn.verifiedFanInAndRouting_invariants",
    view: "VerifiedFanInAndRouting.view.mjs",
  },
  {
    id: "media-delivery",
    file: "MediaDeliveryAndProvenance.lean",
    theorem: "MediaDelivery.mediaDeliveryAndProvenance_invariants",
    view: "MediaDeliveryAndProvenance.view.mjs",
  },
];

const AUXILIARY_AUDIT_TARGETS = [
  {
    id: "aux-group-dispatch",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.untrusted_never_dispatches_across_projects",
  },
  {
    id: "aux-group-supervisor",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.supervisor_cannot_mutate_or_dispatch_group",
  },
  {
    id: "aux-group-titles",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.coordinator_redacts_untrusted_titles",
  },
  {
    id: "aux-group-inheritance",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.inherited_permissions_never_exceed_group_or_grant_privilege",
  },
  {
    id: "aux-group-workers",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.group_worker_budget_and_sibling_conflict_safety",
  },
  {
    id: "aux-group-gates",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.automatic_release_requires_all_gates",
  },
  {
    id: "aux-group-confirmation",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.untrusted_release_requires_owner_confirmation",
  },
  {
    id: "aux-group-provenance",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.release_preserves_human_slice_and_ignores_outputs",
  },
  {
    id: "aux-group-fifo",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.held_intakes_do_not_block_fifo",
  },
  {
    id: "aux-group-close",
    file: "GroupIsolationAndDispatch.lean",
    theorem: "GroupIsolation.held_blocks_target_and_unsettled_predecessor_close",
  },
  {
    id: "aux-space-0",
    file: "SpaceSafetyInvariants.lean",
    theorem: "SpaceSafety.glb_policy_rejects_any_uri_and_non_vrm",
  },
  {
    id: "aux-space-1",
    file: "SpaceSafetyInvariants.lean",
    theorem: "SpaceSafety.avatar_cas_strictly_local_only",
  },
  {
    id: "aux-space-2",
    file: "SpaceSafetyInvariants.lean",
    theorem: "SpaceSafety.stable_slots_preserve_active_positions",
  },
  {
    id: "aux-space-3",
    file: "SpaceSafetyInvariants.lean",
    theorem: "SpaceSafety.folder_lock_projection_redacts_paths_and_hidden_threads",
  },
  {
    id: "aux-space-4",
    file: "SpaceSafetyInvariants.lean",
    theorem: "SpaceSafety.drawer_action_guard_blocks_project_or_gen_mismatch",
  },
  {
    id: "aux-space-5",
    file: "SpaceSafetyInvariants.lean",
    theorem: "SpaceSafety.render_loop_zero_fps_when_hidden_or_idle",
  },
  {
    id: "aux-disposition-safety",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.disposition_safety",
  },
  {
    id: "aux-privileged-never-auto-allows",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.privileged_never_auto_allows",
  },
  {
    id: "aux-privileged-coordinator-or-readonly-denied",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.privileged_coordinator_or_readonly_denied",
  },
  {
    id: "aux-privileged-worker-requires-human",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.privileged_worker_requires_human",
  },
  {
    id: "aux-nonprivileged-policy-preserved",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.nonprivileged_policy_preserved",
  },
  {
    id: "aux-supervisor-cannot-approve-privileged",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.supervisor_cannot_approve_privileged",
  },
  {
    id: "aux-batch-cannot-approve-privileged",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.batch_cannot_approve_privileged",
  },
  {
    id: "aux-coordinator-mode",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.coordinator_mode_denies_mutations",
  },
  {
    id: "aux-untrusted-mode",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.untrusted_mode_never_allows",
  },
  {
    id: "aux-stream-twice",
    file: "StreamSyncInvariants.lean",
    theorem: "StreamSync.applyStream_twice_eq",
  },
  {
    id: "aux-stream-gap",
    file: "StreamSyncInvariants.lean",
    theorem: "StreamSync.applyStream_resubscribe_on_gap",
  },
  {
    id: "aux-turn-multistep",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.terminal_turn_no_multistep",
  },
  {
    id: "aux-startturn-recovery",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.startTurn_never_resumed_on_recovery",
  },
  {
    id: "aux-safemode-record",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.safeMode_monotone_record",
  },
  {
    id: "aux-coord-untrusted-human",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.coordinator_untrusted_spawn_waits_human",
  },
  {
    id: "aux-pairing-ticket-expired",
    file: "TurnContractAndSafety.lean",
    theorem: "TurnContract.pairingTicket_expired_rejected",
  },
  {
    id: "aux-circuit-trip",
    file: "CircuitBreakerAndArena.lean",
    theorem: "CircuitArena.tripCircuit_blocks_and_excludes_failed",
  },
  {
    id: "aux-arena-spawn-valid",
    file: "CircuitBreakerAndArena.lean",
    theorem: "CircuitArena.spawnArena_valid",
  },
  {
    id: "aux-arena-adopt-succeeds",
    file: "CircuitBreakerAndArena.lean",
    theorem: "CircuitArena.adoptWinner_succeeds_for_participant",
  },
  {
    id: "aux-arena-adopt-valid",
    file: "CircuitBreakerAndArena.lean",
    theorem: "CircuitArena.adoptWinner_preserves_validArena",
  },
  {
    id: "aux-arena-adopt-twice",
    file: "CircuitBreakerAndArena.lean",
    theorem: "CircuitArena.adoptWinner_twice_fails",
  },
  {
    id: "aux-contract-partial-not-adoptable",
    file: "EvidenceAndDecisionSafety.lean",
    theorem: "EvidenceDecision.contractPartial_never_adoptable",
  },
  {
    id: "aux-v2-plan-fanin",
    file: "VerifiedFanInAndRouting.lean",
    theorem: "VerifiedFanIn.v2_plan_acyclic_bounded_and_fanin_gated",
  },
  {
    id: "aux-integration-train-adopt",
    file: "VerifiedFanInAndRouting.lean",
    theorem: "VerifiedFanIn.integration_train_adopt_requires_combined_verification_and_live_trees",
  },
  {
    id: "aux-red-green-proof",
    file: "VerifiedFanInAndRouting.lean",
    theorem: "VerifiedFanIn.red_green_requires_base_fail_and_merged_pass",
  },
  {
    id: "aux-non-git-manifest",
    file: "VerifiedFanInAndRouting.lean",
    theorem: "VerifiedFanIn.non_git_manifest_never_enables_git_adopt",
  },
  {
    id: "aux-media-e2ee-ticket",
    file: "MediaDeliveryAndProvenance.lean",
    theorem: "MediaDelivery.e2ee_never_issues_plaintext_ticket",
  },
  {
    id: "aux-media-proxied-local",
    file: "MediaDeliveryAndProvenance.lean",
    theorem: "MediaDelivery.local_ticket_rejected_when_proxied",
  },
  {
    id: "aux-media-proxied-remote",
    file: "MediaDeliveryAndProvenance.lean",
    theorem: "MediaDelivery.proxied_connection_classified_remote",
  },
  {
    id: "aux-media-harvest-diff",
    file: "MediaDeliveryAndProvenance.lean",
    theorem: "MediaDelivery.harvest_excludes_preexisting_unchanged",
  },
  {
    id: "aux-media-untrusted-zero",
    file: "MediaDeliveryAndProvenance.lean",
    theorem: "MediaDelivery.untrusted_media_zero_network_before_reveal",
  },
  {
    id: "aux-media-cas-unlink",
    file: "MediaDeliveryAndProvenance.lean",
    theorem: "MediaDelivery.cas_unlink_preserves_live_references_and_streams",
  },
];

const LEAN_ENV_AUDIT_SCRIPT = `import Lean

open Lean Elab

private def isAllowedAxiom (ax : Name) : Bool :=
  ax == \`propext || ax == \`Quot.sound || ax == \`Classical.choice

private def isNativeAxiom (ax : Name) : Bool :=
  let s := ax.toString
  ax == \`Lean.ofReduceBool ||
  ax == \`Lean.ofReduceNat ||
  ax == \`Lean.trustCompiler ||
  (s.splitOn "._native.").length > 1

private unsafe def auditFile (filePath : String) : IO UInt32 := do
  initSearchPath (← getBuildDir)
  enableInitializersExecution
  let input ← IO.FS.readFile filePath
  let inputCtx := Parser.mkInputContext input filePath
  let (header, parserState, messages) ← Parser.parseHeader inputCtx
  let opts : Options := Elab.async.set {} false
  let imports := HeaderSyntax.imports header
  let stem := System.FilePath.fileStem filePath |>.getD "AuditTarget"
  let (env, messages) ← Elab.processHeaderCore
    (HeaderSyntax.startPos header)
    imports
    false
    opts
    messages
    inputCtx
    (mainModule := Name.mkSimple stem)
    (headerStx? := some header)
  let cmdState := { Command.mkState env messages opts with infoState.enabled := false }
  let finalState ← Elab.IO.processCommands inputCtx parserState cmdState
  let env := finalState.commandState.env
  let privateEnv := env.setExporting false
  let coreCtx : Core.Context := { fileName := filePath, fileMap := inputCtx.fileMap }

  let mut findings : Array String := #[]

  for msg in finalState.commandState.messages.toList do
    let txt ← msg.data.toString
    let clean := txt.trimAscii.toString
    if msg.severity == .error then
      findings := findings.push s!"error at line {msg.pos.line}: {clean}"
    else if msg.severity == .warning && (clean.splitOn "uses 'sorry'").length > 1 then
      findings := findings.push s!"sorry warning at line {msg.pos.line}: {clean}"

  let localDecls := privateEnv.constants.foldStage2 (fun acc n ci => acc.push (n, ci)) #[]
  for (n, ci) in localDecls do
    match ci with
    | .axiomInfo _ =>
      findings := findings.push s!"custom axiom '{n}'"
    | _ =>
      if let some val := ci.value? then
        if val.hasSorry then
          findings := findings.push s!"declaration '{n}' contains sorry in body"
      let axioms ← (collectAxioms n : CoreM (Array Name)).toIO' coreCtx { env := privateEnv }
      for ax in axioms do
        if ax == \`sorryAx then
          findings := findings.push s!"declaration '{n}' depends on sorryAx"
        else if isNativeAxiom ax then
          findings := findings.push s!"declaration '{n}' depends on native computation axiom '{ax}'"
        else if !isAllowedAxiom ax then
          findings := findings.push s!"declaration '{n}' depends on non-standard axiom '{ax}'"

  let resultJson := Json.mkObj [
    ("file", toJson filePath),
    ("localDeclCount", toJson localDecls.size),
    ("findings", toJson findings)
  ]
  IO.println resultJson.compress
  return if findings.isEmpty then 0 else 1

def main (args : List String) : IO UInt32 := do
  match args with
  | [filePath] => unsafe auditFile filePath
  | _ =>
    IO.eprintln "usage: lean --run AuditModule.lean <file.lean>"
    return 2
`;

function parseCliArgs(argv) {
  let mode = "check";
  let sawMode = false;
  for (const arg of argv) {
    if (arg === "--check") {
      if (sawMode && mode !== "check") {
        throw new Error("Cannot combine --check and --write.");
      }
      mode = "check";
      sawMode = true;
    } else if (arg === "--write") {
      if (sawMode && mode !== "write") {
        throw new Error("Cannot combine --check and --write.");
      }
      mode = "write";
      sawMode = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { mode };
}

function buildToolEnv() {
  const nodeBinDir = path.dirname(process.execPath);
  const currentPath = process.env.PATH ?? "";
  const nextPath = currentPath ? `${nodeBinDir}${path.delimiter}${currentPath}` : nodeBinDir;
  const env = { ...process.env, PATH: nextPath };

  const miseBase = process.env.STATECHART_MISE_DATA_DIR?.trim();
  if (miseBase) {
    const resolved = path.resolve(miseBase);
    env.MISE_DATA_DIR = resolved;
    env.MISE_CACHE_DIR = path.join(resolved, "cache");
    env.MISE_STATE_DIR = path.join(resolved, "state");
  }
  return env;
}

function runCommand(command, args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));

    let error;
    child.on("error", (err) => {
      error = err;
    });
    child.on("close", (code, signal) => {
      resolve({
        code,
        signal,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
        error,
      });
    });
  });
}

function platformKeyOf() {
  if (process.platform === "darwin" && process.arch === "arm64") {
    return "darwin_aarch64";
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return "darwin_x86_64";
  }
  if (process.platform === "linux" && process.arch === "x64") {
    return "linux_x86_64";
  }
  if (process.platform === "linux" && process.arch === "arm64") {
    return "linux_aarch64";
  }
  return undefined;
}

function parseLeanVersion(stdout) {
  const match = stdout.match(/version\s+(\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?)/);
  return match ? `v${match[1]}` : undefined;
}

async function resolveLeanBinary(env) {
  const leanExe = process.platform === "win32" ? "lean.exe" : "lean";

  if (env.LEAN_SYSROOT) {
    const candidate = path.join(env.LEAN_SYSROOT, "bin", leanExe);
    if (fs.existsSync(candidate)) {
      return { lean: candidate, env };
    }
  }

  const pathProbe = await runCommand(leanExe, ["--version"], {
    cwd: __dirname,
    env,
  });
  if (pathProbe.code === 0 && parseLeanVersion(pathProbe.stdout) === SUPPORTED_LEAN) {
    return { lean: leanExe, env };
  }

  const platformKey = platformKeyOf();
  if (platformKey) {
    const asset = LEAN_RELEASE_ASSETS[platformKey];
    const bare = SUPPORTED_LEAN.replace(/^v/, "");
    const url = `https://github.com/leanprover/lean4/releases/download/${SUPPORTED_LEAN}/${asset.filename}`;
    const toolSpec = `http:lean[url=${url},checksum=sha256:${asset.sha256}]@${bare}`;
    const miseEnv = { ...env, MISE_CEILING_PATHS: __dirname };
    const whereRes = await runCommand("mise", ["where", toolSpec], {
      cwd: __dirname,
      env: miseEnv,
    });
    if (whereRes.code === 0) {
      const root = whereRes.stdout.trim();
      const candidates = [
        path.join(root, "bin"),
        ...fs
          .readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(root, entry.name, "bin")),
      ];
      for (const binDir of candidates) {
        const candidate = path.join(binDir, leanExe);
        if (fs.existsSync(candidate)) {
          const nextEnv = {
            ...env,
            PATH: `${binDir}${path.delimiter}${env.PATH ?? ""}`,
          };
          return { lean: candidate, env: nextEnv };
        }
      }
    }
  }

  throw new Error(`Unable to resolve Lean ${SUPPORTED_LEAN} binary after statechart run.`);
}

/**
 * Strips Lean comments (`-- ...` and nested `/- ... -/`) and string/char literals
 * while preserving every newline character so 1-based line numbers remain exact.
 * Guillemet identifiers (`«...»`) are preserved intact for declaration parsing.
 */
export function stripLeanCommentsAndStrings(source) {
  const out = [];
  let i = 0;
  const n = source.length;
  let blockDepth = 0;

  const isIdentContinue = (ch) => ch !== undefined && /[\p{L}\p{N}_'₀-₉ₐ-ₜ]/u.test(ch);

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (blockDepth > 0) {
      if (ch === "/" && next === "-") {
        blockDepth += 1;
        out.push(" ", " ");
        i += 2;
        continue;
      }
      if (ch === "-" && next === "/") {
        blockDepth -= 1;
        out.push(" ", " ");
        i += 2;
        continue;
      }
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
      continue;
    }

    // Guillemet identifier: keep verbatim so «...» names are never corrupted.
    if (ch === "«") {
      out.push(ch);
      i += 1;
      while (i < n && source[i] !== "»") {
        out.push(source[i]);
        i += 1;
      }
      if (i < n) {
        out.push(source[i]);
        i += 1;
      }
      continue;
    }

    // Block comment start (including /-- doc comments and /-! module docs)
    if (ch === "/" && next === "-") {
      blockDepth = 1;
      out.push(" ", " ");
      i += 2;
      continue;
    }

    // Line comment
    if (ch === "-" && next === "-") {
      while (i < n && source[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    // String literal
    if (ch === '"') {
      out.push(" ");
      i += 1;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          out.push(" ");
          i += 1;
          if (i < n) {
            out.push(source[i] === "\n" ? "\n" : " ");
            i += 1;
          }
          continue;
        }
        if (c === '"') {
          out.push(" ");
          i += 1;
          break;
        }
        out.push(c === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }

    // Character literal (avoid treating identifier prime like `x'` as char literal)
    if (ch === "'" && !isIdentContinue(source[i - 1])) {
      if (next === "\\" && i + 3 < n && source[i + 3] === "'") {
        out.push(" ", " ", " ", " ");
        i += 4;
        continue;
      }
      if (next !== undefined && next !== "\n" && next !== "'" && source[i + 2] === "'") {
        out.push(" ", " ", " ");
        i += 3;
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function normalizeLeafName(qualifiedName) {
  const segments = [];
  let i = 0;
  let current = "";
  while (i < qualifiedName.length) {
    const ch = qualifiedName[i];
    if (ch === "«") {
      const end = qualifiedName.indexOf("»", i + 1);
      if (end === -1) {
        current += qualifiedName.slice(i);
        break;
      }
      current += qualifiedName.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (ch === ".") {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  segments.push(current);
  return segments[segments.length - 1] ?? qualifiedName;
}

const DECL_MODIFIER_PREFIX =
  "(?:(?:@\\[[^\\]]*\\]|private|protected|noncomputable|unsafe|partial|nonrec|scoped|local|meta)\\s+)*";
const IDENT_SEGMENT = "(?:«[^»\\n]+»|[\\p{L}_][\\p{L}\\p{N}_'!?₀-₉ₐ-ₜ]*)";
const QUALIFIED_IDENT = `${IDENT_SEGMENT}(?:\\.${IDENT_SEGMENT})*`;

const NAMED_DECL_RE = new RegExp(
  `^\\s*${DECL_MODIFIER_PREFIX}(axiom|theorem|lemma|def|abbrev|opaque)\\s+(${QUALIFIED_IDENT})(?=$|[\\s:({\\[])`,
  "u",
);
const INSTANCE_OR_EXAMPLE_RE = new RegExp(
  `^\\s*${DECL_MODIFIER_PREFIX}(instance|example)(?:\\s+(${QUALIFIED_IDENT}))?(?=$|[\\s:({\\[])`,
  "u",
);

/**
 * Extracts top-level / namespaced Lean declarations from comment-and-string-stripped source
 * with exact 1-based line numbers, supporting Unicode identifiers and guillemets `«...»`.
 */
export function extractLeanDeclarations(strippedSource) {
  const lines = strippedSource.split("\n");
  const declarations = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    const lineNumber = idx + 1;

    const namedMatch = lineText.match(NAMED_DECL_RE);
    if (namedMatch) {
      const kind = namedMatch[1];
      const rawName = namedMatch[2];
      declarations.push({
        kind,
        rawName,
        leaf: normalizeLeafName(rawName),
        line: lineNumber,
      });
      continue;
    }

    const instMatch = lineText.match(INSTANCE_OR_EXAMPLE_RE);
    if (instMatch) {
      const kind = instMatch[1];
      const rawName = instMatch[2] ?? `<anonymous ${kind}>`;
      declarations.push({
        kind,
        rawName,
        leaf: instMatch[2] ? normalizeLeafName(instMatch[2]) : rawName,
        line: lineNumber,
      });
    }
  }

  return declarations;
}

async function runStatechartTarget(target, env) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `verify-lean-${target.id}-`));
  const outDir = path.join(tmpDir, "out");
  const leanFile = path.join(__dirname, target.file);
  const args = [leanFile, target.theorem, "--out", outDir];
  if (target.view) {
    args.push("--view", path.join(__dirname, target.view));
  }

  try {
    const res = await runCommand(STATECHART_BIN, args, {
      cwd: REPO_ROOT,
      env,
    });
    if (res.code !== 0) {
      const detail =
        res.stderr.trim() || res.stdout.trim() || res.error?.message || `exit ${res.code}`;
      throw new Error(
        `[STATECHART] ${target.file} (${target.theorem}) failed (exit ${res.code}):\n${detail}`,
      );
    }

    const reportPath = path.join(outDir, "report.md");
    const factsPath = path.join(outDir, "facts.json");
    if (!fs.existsSync(reportPath) || !fs.existsSync(factsPath)) {
      throw new Error(
        `[STATECHART] ${target.file} (${target.theorem}) did not emit report.md and facts.json.`,
      );
    }

    const report = fs.readFileSync(reportPath, "utf8");
    const reportLines = report.split(/\r?\n/);
    const verdictLine = reportLines[2] ?? "";
    if (!verdictLine.startsWith("Clean. Closed proof")) {
      throw new Error(
        `[AUDIT] ${target.file} (${target.theorem}) report verdict line does not start with 'Clean. Closed proof':\n${report.slice(0, 300)}`,
      );
    }

    const facts = JSON.parse(fs.readFileSync(factsPath, "utf8"));
    auditFactsJson(target, facts);

    const artifacts = new Map();
    if (target.view) {
      for (const name of COMMITTED_ARTIFACTS) {
        const artifactPath = path.join(outDir, name);
        if (!fs.existsSync(artifactPath)) {
          throw new Error(
            `[STATECHART] Primary target ${target.id} (${target.theorem}) is missing required artifact '${name}'.`,
          );
        }
        artifacts.set(name, fs.readFileSync(artifactPath, "utf8"));
      }
    }

    return { target, facts, artifacts };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function auditFactsJson(target, facts) {
  const messages = Array.isArray(facts.messages) ? facts.messages : [];
  for (const msg of messages) {
    if (msg.severity === "error") {
      throw new Error(
        `[AUDIT] ${target.file} (${target.theorem}) has Lean error at line ${msg.at?.line}: ${msg.text}`,
      );
    }
    if (
      msg.severity === "warning" &&
      typeof msg.text === "string" &&
      msg.text.includes("uses 'sorry'")
    ) {
      throw new Error(
        `[AUDIT] ${target.file} (${target.theorem}) has sorry warning at line ${msg.at?.line}: ${msg.text}`,
      );
    }
  }

  const axioms = Array.isArray(facts.axioms) ? facts.axioms : [];
  for (const ax of axioms) {
    if (!ALLOWED_STANDARD_AXIOMS.has(ax)) {
      throw new Error(
        `[AUDIT] ${target.file} (${target.theorem}) depends on forbidden axiom '${ax}'.`,
      );
    }
  }

  const outside = Array.isArray(facts.outside) ? facts.outside : [];
  for (const ext of outside) {
    for (const ax of ext.axioms ?? []) {
      if (!ALLOWED_STANDARD_AXIOMS.has(ax)) {
        throw new Error(
          `[AUDIT] ${target.file} (${target.theorem}) outside decl '${ext.name}' uses forbidden axiom '${ax}'.`,
        );
      }
    }
  }

  const decls = Array.isArray(facts.decls) ? facts.decls : [];
  for (const decl of decls) {
    if (decl.kind === "axiom") {
      throw new Error(
        `[AUDIT] ${target.file} (${target.theorem}) references custom axiom '${decl.userName ?? decl.name}'.`,
      );
    }
    if (Array.isArray(decl.sorries) && decl.sorries.length > 0) {
      throw new Error(
        `[AUDIT] ${target.file} (${target.theorem}) decl '${decl.userName ?? decl.name}' contains ${decl.sorries.length} sorry(s).`,
      );
    }
  }
}

async function runLeanEnvironmentAudit(leanFile, leanToolchain) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-lean-env-"));
  const scriptPath = path.join(tmpDir, "AuditModule.lean");
  const absTarget = path.join(__dirname, leanFile);
  try {
    fs.writeFileSync(scriptPath, LEAN_ENV_AUDIT_SCRIPT, "utf8");
    const res = await runCommand(leanToolchain.lean, ["--run", scriptPath, absTarget], {
      cwd: __dirname,
      env: leanToolchain.env,
    });
    const trimmedOut = res.stdout.trim();
    if (trimmedOut) {
      const lastLine = trimmedOut.split(/\r?\n/).pop();
      try {
        const parsed = JSON.parse(lastLine);
        if (Array.isArray(parsed.findings) && parsed.findings.length > 0) {
          throw new Error(
            `[AUDIT] ${leanFile} failed Lean environment audit:\n  - ${parsed.findings.join("\n  - ")}`,
          );
        }
        if (res.code === 0) {
          return parsed;
        }
      } catch (parseErr) {
        if (parseErr instanceof Error && parseErr.message.startsWith("[AUDIT]")) {
          throw parseErr;
        }
      }
    }
    const detail =
      res.stderr.trim() || res.stdout.trim() || res.error?.message || `exit ${res.code}`;
    throw new Error(
      `[AUDIT] ${leanFile} Lean environment audit failed (exit ${res.code}):\n${detail}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function auditFileDeclarations(leanFile, auditedFactsList) {
  const absPath = path.join(__dirname, leanFile);
  const rawSource = fs.readFileSync(absPath, "utf8");
  const stripped = stripLeanCommentsAndStrings(rawSource);
  const decls = extractLeanDeclarations(stripped);

  const auditedKeys = new Set();
  for (const facts of auditedFactsList) {
    for (const decl of facts.decls ?? []) {
      if (decl.line === undefined || decl.line === null) {
        continue;
      }
      if (typeof decl.userName === "string") {
        auditedKeys.add(`${decl.line}:${normalizeLeafName(decl.userName)}`);
      }
      if (typeof decl.name === "string") {
        auditedKeys.add(`${decl.line}:${normalizeLeafName(decl.name)}`);
      }
    }
  }

  let theoremCount = 0;
  let nonTheoremDeclCount = 0;

  for (const decl of decls) {
    if (decl.kind === "axiom") {
      throw new Error(`[AUDIT] ${leanFile}:${decl.line} declares custom axiom '${decl.leaf}'.`);
    }
    if (decl.kind === "theorem" || decl.kind === "lemma") {
      theoremCount += 1;
      const key = `${decl.line}:${decl.leaf}`;
      if (!auditedKeys.has(key)) {
        throw new Error(
          `[AUDIT] ${leanFile}:${decl.line} declares unaudited ${decl.kind} '${decl.leaf}' (key '${key}' not found in facts.json).`,
        );
      }
      continue;
    }
    nonTheoremDeclCount += 1;
  }

  return { theoremCount, nonTheoremDeclCount };
}

function syncOrCheckOutputs(primaryResults, mode) {
  const expectedIds = new Set(PRIMARY_TARGETS.map((t) => t.id));

  if (mode === "write") {
    fs.mkdirSync(OUT_ROOT, { recursive: true });
    for (const entry of fs.readdirSync(OUT_ROOT)) {
      if (!expectedIds.has(entry)) {
        fs.rmSync(path.join(OUT_ROOT, entry), { recursive: true, force: true });
      }
    }

    for (const result of primaryResults) {
      const targetDir = path.join(OUT_ROOT, result.target.id);
      fs.mkdirSync(targetDir, { recursive: true });
      const allowedFiles = new Set(COMMITTED_ARTIFACTS);
      for (const existing of fs.readdirSync(targetDir)) {
        if (!allowedFiles.has(existing)) {
          fs.rmSync(path.join(targetDir, existing), { recursive: true, force: true });
        }
      }
      for (const name of COMMITTED_ARTIFACTS) {
        const content = result.artifacts.get(name);
        fs.writeFileSync(path.join(targetDir, name), content, "utf8");
      }
    }
    return;
  }

  // --check mode: strict zero-drift and no extra files (e.g. facts.json)
  if (!fs.existsSync(OUT_ROOT)) {
    throw new Error(
      `[DRIFT] Output directory '${path.relative(REPO_ROOT, OUT_ROOT)}' is missing. Run 'pnpm verify:lean:write'.`,
    );
  }

  const actualOutEntries = fs.readdirSync(OUT_ROOT).sort();
  const expectedOutEntries = [...expectedIds].sort();
  if (
    actualOutEntries.length !== expectedOutEntries.length ||
    actualOutEntries.some((entry, idx) => entry !== expectedOutEntries[idx])
  ) {
    throw new Error(
      `[DRIFT] Unexpected entries in verification/lean/out/: found [${actualOutEntries.join(", ")}], expected [${expectedOutEntries.join(", ")}].`,
    );
  }

  for (const result of primaryResults) {
    const targetDir = path.join(OUT_ROOT, result.target.id);
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      throw new Error(
        `[DRIFT] Missing output directory 'verification/lean/out/${result.target.id}'. Run 'pnpm verify:lean:write'.`,
      );
    }

    const actualFiles = fs.readdirSync(targetDir).sort();
    const expectedFiles = [...COMMITTED_ARTIFACTS].sort();
    if (
      actualFiles.length !== expectedFiles.length ||
      actualFiles.some((file, idx) => file !== expectedFiles[idx])
    ) {
      throw new Error(
        `[DRIFT] verification/lean/out/${result.target.id} must contain ONLY [${expectedFiles.join(", ")}], found [${actualFiles.join(", ")}].`,
      );
    }

    for (const name of COMMITTED_ARTIFACTS) {
      const committedPath = path.join(targetDir, name);
      const committed = fs.readFileSync(committedPath, "utf8");
      const generated = result.artifacts.get(name);
      if (committed !== generated) {
        throw new Error(
          `[DRIFT] verification/lean/out/${result.target.id}/${name} differs from fresh Lean proof output. Run 'pnpm verify:lean:write'.`,
        );
      }
    }
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}

async function main() {
  let mode;
  try {
    ({ mode } = parseCliArgs(process.argv.slice(2)));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error("Usage: node verification/lean/verify-lean.mjs [--check | --write]");
    process.exit(2);
  }

  if (!fs.existsSync(STATECHART_BIN)) {
    console.error(`[ERROR] Vendored statechart CLI not found at ${STATECHART_BIN}`);
    process.exit(2);
  }

  const env = buildToolEnv();
  const allTargets = [...PRIMARY_TARGETS, ...AUXILIARY_AUDIT_TARGETS];
  const uniqueFiles = [...new Set(allTargets.map((t) => t.file))];

  // Run first target sequentially to avoid initial `mise install` race condition
  const [firstTarget, ...restTargets] = allTargets;
  const firstResult = await runStatechartTarget(firstTarget, env);

  // Resolve Lean toolchain once (guaranteed installed after first statechart run)
  const leanToolchain = await resolveLeanBinary(env);

  // Bound concurrent Lean 4 compiler invocations so CI runners with modest RAM (e.g. 16 GiB)
  // do not OOM when auditing primary and auxiliary targets.
  const cpuCount =
    typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  const envConcurrency = Number.parseInt(process.env.VERIFY_LEAN_CONCURRENCY ?? "", 10);
  const leanConcurrency =
    Number.isInteger(envConcurrency) && envConcurrency > 0
      ? envConcurrency
      : Math.max(1, Math.min(2, cpuCount));

  const restResults = await runWithConcurrency(restTargets, leanConcurrency, (target) =>
    runStatechartTarget(target, env),
  );
  const envAudits = await runWithConcurrency(uniqueFiles, leanConcurrency, async (file) => ({
    file,
    audit: await runLeanEnvironmentAudit(file, leanToolchain),
  }));

  const allResults = [firstResult, ...restResults];
  const primaryIds = new Set(PRIMARY_TARGETS.map((t) => t.id));
  const primaryResults = allResults.filter((r) => primaryIds.has(r.target.id));

  // Cross-check every theorem/lemma by `{line}:{leaf}` against facts.json and reject any `axiom`
  const factsByFile = new Map();
  for (const result of allResults) {
    const list = factsByFile.get(result.target.file) ?? [];
    list.push(result.facts);
    factsByFile.set(result.target.file, list);
  }

  let totalTheorems = 0;
  let totalNonTheoremDecls = 0;
  for (const file of uniqueFiles) {
    const counts = auditFileDeclarations(file, factsByFile.get(file) ?? []);
    totalTheorems += counts.theoremCount;
    totalNonTheoremDecls += counts.nonTheoremDeclCount;
  }

  // Enforce committed artifacts policy (only lemmas.mmd, proof.mmd, report.md)
  syncOrCheckOutputs(primaryResults, mode);

  const totalEnvDecls = envAudits.reduce((sum, item) => sum + (item.audit.localDeclCount ?? 0), 0);
  const actionLabel = mode === "write" ? "written and verified" : "clean and zero-drift";
  console.log(
    `[OK] All Lean 4 proofs are ${actionLabel} (${PRIMARY_TARGETS.length} primary targets, ${AUXILIARY_AUDIT_TARGETS.length} auxiliary targets, ${totalTheorems} theorems/lemmas matched by line:leaf, ${totalNonTheoremDecls} source non-theorem decls, ${totalEnvDecls} Lean environment constants audited).`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
