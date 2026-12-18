export { App } from "./App.js";
export {
  applyComposerCommandToDraft,
  buildComposerCommandOptions,
  type CommandCatalogSource,
  type ComposerCommandCategory,
  type ComposerCommandOption,
  extractLeadingTriggerQuery,
  filterComposerCommandOptions,
  isCommandCatalog,
  type LeadingTriggerQuery,
  type LoadCommands,
} from "./command-options.js";
export {
  type ArenaAdoptionStrategy,
  type ArenaDiffTotals,
  type ArenaWorkerEntry,
  buildArenaWorkerEntries,
  computeArenaDiffTotals,
} from "./components/ArenaSplitView.js";
export {
  formatReminderTime,
  type PartitionedWorkers,
  partitionWorkerThreads,
} from "./components/LeftSidebar.js";
export {
  computeReminderTimestamp,
  formatCircuitStateLabel,
  type ProjectSettingsUpdateInput,
  type ReminderPreset,
} from "./components/RightInspector.js";
export {
  getContextEntriesByDoc,
  partitionContextProposals,
  SHARED_CONTEXT_DOC_LABELS,
  SHARED_CONTEXT_DOC_NAMES,
} from "./components/SharedContextPanel.js";
export {
  ALL_TASK_STATUSES,
  groupTasksByStatus,
  PRIMARY_TASK_STATUSES,
  TASK_STATUS_META,
  type TaskBoardViewMode,
  type TaskStatusMeta,
} from "./components/TaskBoard.js";
export {
  createPlainTokens,
  type DiffLineKind,
  detectShikiLang,
  type HighlightedLines,
  type HighlightedToken,
  type ParsedDiffLine,
  parseUnifiedPatch,
  resolveShikiLang,
  type ShikiWorkerRequest,
  type ShikiWorkerResponse,
  type SupportedShikiLang,
} from "./diff-parser.js";
export {
  getAllMarkdownBlocks,
  type IncrementalParseState,
  type InlineToken,
  type MarkdownBlock,
  parseInlineMarkdown,
  parseMarkdownIncremental,
  parseTaskListItem,
  type TableAlignment,
  type TaskListItem,
} from "./markdown.js";
export {
  getMobileBridge,
  isMobileShell,
  type MobileDeepLinkEvent,
  type MobileHapticKind,
  type MobileHostSettingsPatch,
  type MobileHostStateSnapshot,
  type MobileHostSummary,
  type MobilePlatform,
  type MobilePlatformBridge,
  type MobilePushSettings,
  type MobilePushSettingsPatch,
  type MobileRouteTransport,
  type MobileScannedPairingQr,
  type MobileUnsubscribe,
  triggerMobileHaptic,
} from "./mobile-bridge.js";
export {
  type EncodeQrOptions,
  encodeQrMatrix,
  type QrEccLevel,
  type QrMatrix,
  type RenderedQrSvg,
  type RenderQrSvgOptions,
  renderQrSvg,
} from "./qr-svg.js";
export {
  createShikiHighlightClient,
  getSharedShikiHighlightClient,
  type ShikiHighlightClient,
  type ShikiWorkerLike,
} from "./shiki-client.js";
export {
  normalizeEngineToken,
  type ParsedSlashCommand,
  parseSlashCommand,
  SLASH_COMMAND_HINTS,
  type SlashCommandHint,
} from "./slash-commands.js";
export {
  type CommandErrorNotice,
  computeStreamAppend,
  createWorkspaceStore,
  type OnDeltaResult,
  type OnStreamResult,
  type OptimisticUserMessageInput,
  type PendingCommandEntry,
  type StreamApplyResult,
  type WorkspaceStore,
  type WorkspaceStoreCallbacks,
  type WorkspaceStoreEnv,
  type WorkspaceStoreState,
} from "./store.js";
export {
  type ConnectionStatus,
  createWorkspaceWsClient,
  resolveWsUrl,
  type SwitchEndpointOptions,
  type WorkspaceWsClient,
  type WorkspaceWsClientOptions,
} from "./ws-client.js";
