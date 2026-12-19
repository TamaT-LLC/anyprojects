import { describe, expect, it } from "vitest";
import {
  confirmSharedFileLease,
  interruptSharedFileLease,
  sharedFileDeadline,
  startSharedFileLease,
} from "../src/shared-file-lease.js";

describe("shared file preview lease", () => {
  it("bounds a reconnect attempt to the original 30-second deadline", () => {
    const open = startSharedFileLease(100, 300_000);
    const grace = interruptSharedFileLease(open, 10_000);
    expect(sharedFileDeadline(grace)).toBe(40_000);
    expect(interruptSharedFileLease(grace, 29_999)).toBe(grace);
    expect(confirmSharedFileLease(grace, 40_000, 300_000)).toBeNull();
  });

  it("cannot extend the original lease on reconnect or show an expired snapshot", () => {
    const shortLease = interruptSharedFileLease(startSharedFileLease(0, 5000), 2000);
    expect(sharedFileDeadline(shortLease)).toBe(5000);
    expect(confirmSharedFileLease(shortLease, 3000, 300_000)).toEqual({
      expiresAt: 5000,
      graceUntil: null,
    });
    expect(confirmSharedFileLease(shortLease, 5000, 300_000)).toBeNull();
  });
});
