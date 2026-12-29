import type { PacedWebSocketSender } from "../../remote/paced-ws-sender.js";
import type { ArenaPreviewSession } from "../arena-preview.js";
import type { MediaResolvedTarget } from "../media-ticket.js";
import type {
  FileHandle,
  IncomingMessage,
  Readable,
  ServerResponse,
  WebSocket,
} from "./platform.js";
import type {
  DeliveryTransport,
  MediaTicketTarget,
  ProjectionOp,
  RemoteAuthContext,
  WorkspaceProjectionSnapshot,
} from "./protocol.js";
import type { SnapshotExtras } from "./types.js";

export interface CachedDbSnapshot {
  readonly seq: number;
  readonly state: WorkspaceProjectionSnapshot;
  readonly streamingLengths: readonly (readonly [string, number])[];
}

export interface SnapshotBroadcastCache {
  spaceCatalog?: string;
  liveTextMap?: ReadonlyMap<string, string>;
  extras?: SnapshotExtras;
  readonly dbSnapshots: Map<string, CachedDbSnapshot>;
  readonly compactDbSnapshots?: Map<string, CachedDbSnapshot>;
  readonly localDirectFrames: Map<string, string>;
  localRedirectedFrames?: Map<string, Map<string, string>>;
  readonly compactLocalDirectFrames?: Map<string, string>;
  compactLocalRedirectedFrames?: Map<string, Map<string, string>>;
}

export interface LiveStreamEntry {
  readonly messageId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  chunks: string[];
  chunkEnds: number[];
  totalLen: number;
  materialized: string | null;
  completed: boolean;
}

export interface OpenE2eeMediaTransfer {
  readonly targetKind: MediaTicketTarget["kind"];
  readonly transferId: string;
  readonly client: ClientSubscriptionState;
  readonly artifactId: string;
  readonly resolved: MediaResolvedTarget;
  readonly projectId: string | null;
  readonly threadId: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly release: () => void;
  handle: FileHandle | null;
  handlePromise: Promise<FileHandle> | null;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  released: boolean;
}

export interface InFlightE2eeMediaRead {
  readonly requestId: string;
  readonly transferId: string;
  readonly offset: number;
  readonly length: number;
  deferred: boolean;
  executing: boolean;
  cancelled: boolean;
}

export interface ActiveHttpMediaStream {
  readonly targetKind: MediaTicketTarget["kind"];
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly deviceId: string | null;
  readonly projectId: string | null;
  readonly threadId: string;
  readonly readStream: Readable;
  readonly release: () => void;
  readonly destroy: (reason?: string) => void;
  idleTimer: ReturnType<typeof setTimeout> | null;
  destroyed: boolean;
}

export interface ClientSubscriptionState {
  pendingSpaceCatalog?: boolean;
  readonly ws: WebSocket;
  readonly authContext: RemoteAuthContext;
  readonly deliveryTransport: DeliveryTransport;
  readonly mediaBaseUrl: string;
  readonly mediaTransfers: Map<string, OpenE2eeMediaTransfer>;
  pendingMediaOpens: number;
  pendingFilePreviews: number;
  pendingHtmlReads: number;
  scanningInstructions: boolean;
  readonly inFlightMediaReads: Set<InFlightE2eeMediaRead>;
  foreground: boolean;
  alive: boolean;
  preview: ArenaPreviewSession | null;
  subscribed: boolean;
  excludeArchivedHistory: boolean;
  projectId: string;
  liveThreads: Set<string>;
  sentOff: Map<string, number>;
  lastSentSeq: number;
  readonly pacedSender: PacedWebSocketSender | null;
  backpressureOverSince: number | null;
  backpressureMinBufferedBytes: number;
  backpressureLastFlushedBytes: number;
  heartbeatLastFlushedBytes: number;
}

export interface DeltaHistoryEntry {
  readonly projectId: string;
  readonly prevSeq: number;
  readonly seq: number;
  readonly ops: readonly ProjectionOp[];
}
