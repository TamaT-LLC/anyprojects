import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JournalDb } from "../src/db/index.js";

const tempDirs: string[] = [];

function createTempJournalPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "anyprojects-journal-test-"));
  tempDirs.push(dir);
  return join(dir, "journal.db");
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("JournalDb", () => {
  it("enforces the 250-500ms flush interval constraint", () => {
    expect(() => new JournalDb(":memory:", { flushIntervalMs: 100 })).toThrow(RangeError);
    expect(() => new JournalDb(":memory:", { flushIntervalMs: 600 })).toThrow(RangeError);

    const db = new JournalDb(":memory:", { flushIntervalMs: 300 });
    expect(db.intervalMs).toBe(300);
    db.close();
  });

  it("coalesces rapid stream updates into 1 row per active message UPSERTed every 250-500ms and deletes on completion", () => {
    vi.useFakeTimers();
    let clock = 10_000;
    const journalPath = createTempJournalPath();
    const journal = new JournalDb(journalPath, {
      flushIntervalMs: 300,
      now: () => clock,
    });

    try {
      // Simulate 5 rapid token chunks within 100ms
      journal.recordInflight({
        messageId: "m-1",
        threadId: "th-1",
        turnId: "turn-1",
        text: "Hel",
      });
      journal.recordInflight({
        messageId: "m-1",
        threadId: "th-1",
        turnId: "turn-1",
        text: "Hello",
      });
      journal.recordInflight({
        messageId: "m-1",
        threadId: "th-1",
        turnId: "turn-1",
        text: "Hello world",
      });

      // Not flushed before the 300ms window
      vi.advanceTimersByTime(200);
      expect(journal.listAll()).toHaveLength(0);
      expect(journal.totalUpserts).toBe(0);

      // Flushes once at 300ms with the latest coalesced text
      clock = 10_300;
      vi.advanceTimersByTime(100);
      expect(journal.totalUpserts).toBe(1);
      expect(journal.listAll()).toEqual([
        {
          messageId: "m-1",
          threadId: "th-1",
          turnId: "turn-1",
          text: "Hello world",
          updatedAt: 10_300,
        },
      ]);

      // Subsequent update overwrites the SAME single row via UPSERT
      journal.recordInflight({
        messageId: "m-1",
        threadId: "th-1",
        turnId: "turn-1",
        text: "Hello world! 🚀",
      });
      clock = 10_600;
      vi.advanceTimersByTime(300);
      expect(journal.totalUpserts).toBe(2);
      expect(journal.listAll()).toHaveLength(1);
      expect(journal.listAll()[0]?.text).toBe("Hello world! 🚀");

      // Immediate flushNow works for graceful shutdown
      journal.recordInflight({
        messageId: "m-2",
        threadId: "th-1",
        turnId: "turn-1",
        text: "thought chunk",
      });
      clock = 10_650;
      expect(journal.flushNow()).toBe(1);
      expect(journal.listAll()).toHaveLength(2);

      // Deleting by turn removes all rows for that turn
      journal.deleteByTurn("turn-1");
      expect(journal.listAll()).toHaveLength(0);
    } finally {
      journal.close();
    }
  });
});
