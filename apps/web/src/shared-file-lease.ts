import { SHARED_FILE_GRACE_MS, SHARED_FILE_LEASE_MS } from "@anyprojects/contracts";

export interface SharedFileLease {
  readonly expiresAt: number;
  readonly graceUntil: number | null;
}

export function startSharedFileLease(now: number, ttlMs: number): SharedFileLease {
  return { expiresAt: now + Math.min(ttlMs, SHARED_FILE_LEASE_MS), graceUntil: null };
}

export function interruptSharedFileLease(lease: SharedFileLease, now: number): SharedFileLease {
  return lease.graceUntil === null ? { ...lease, graceUntil: now + SHARED_FILE_GRACE_MS } : lease;
}

export function sharedFileDeadline(lease: SharedFileLease): number {
  return Math.min(lease.expiresAt, lease.graceUntil ?? Infinity);
}

export function confirmSharedFileLease(
  lease: SharedFileLease,
  now: number,
  ttlMs: number,
): SharedFileLease | null {
  if (now >= sharedFileDeadline(lease) || ttlMs <= 0) return null;
  return {
    expiresAt: Math.min(lease.expiresAt, startSharedFileLease(now, ttlMs).expiresAt),
    graceUntil: null,
  };
}
