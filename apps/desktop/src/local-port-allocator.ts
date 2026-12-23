import net from "node:net";
import { DEFAULT_REMOTE_DAEMON_PORT, isValidPortNumber } from "@anyprojects/contracts";

function defaultReservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate local tunnel port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

export interface LocalPortLease {
  readonly port: number;
  release(): void;
}

/** listen(0) を閉じた後も、同じ Desktop 内での重複貸出を防ぐ。 */
export class LocalPortAllocator {
  private readonly leased = new Set<number>();
  private queue = Promise.resolve();

  constructor(
    private readonly daemonPort: () => number = () => DEFAULT_REMOTE_DAEMON_PORT,
    private readonly reservePort: () => Promise<number> = defaultReservePort,
  ) {}

  acquire(): Promise<LocalPortLease> {
    const next = this.queue.then(async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const port = await this.reservePort();
        if (
          !isValidPortNumber(port) ||
          port === DEFAULT_REMOTE_DAEMON_PORT ||
          port === this.daemonPort() ||
          this.leased.has(port)
        )
          continue;
        this.leased.add(port);
        let released = false;
        return {
          port,
          release: () => {
            if (!released) this.leased.delete(port);
            released = true;
          },
        };
      }
      throw new Error("No free SSH tunnel port available.");
    });
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
