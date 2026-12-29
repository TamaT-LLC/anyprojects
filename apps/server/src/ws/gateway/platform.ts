// Node.js と ws の依存をまとめ、隔離解析で同じ外部モジュールを何度も解決しないようにする。
export { randomUUID } from "node:crypto";
export { constants as fsConstants, createReadStream, read as fsRead } from "node:fs";
export { type FileHandle, open, readdir, stat } from "node:fs/promises";
export {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
export type { AddressInfo } from "node:net";
export { homedir } from "node:os";
export { dirname, resolve } from "node:path";
export { Readable } from "node:stream";
export { WebSocket, WebSocketServer } from "ws";
