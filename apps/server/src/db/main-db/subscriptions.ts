import {
  MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS,
  recordSubscriptionDedupeKey,
  type SubscriptionDedupeState,
} from "../../orchestrator/state-machine.js";
import {
  mapSubscriptionRow,
  type RawSubscriptionDedupeRow,
  type RawSubscriptionRow,
} from "../phase5-rows.js";
import type { DbReader } from "./connection.js";
import type { SubscriptionRecord } from "./contracts.js";

export function listSubscriptions(db: DbReader, projectId?: string): SubscriptionRecord[] {
  const rows = (
    projectId !== undefined
      ? db
          .prepareRead(
            `SELECT * FROM subscriptions WHERE project_id = ? ORDER BY created_at ASC, id ASC`,
          )
          .all(projectId)
      : db.prepareRead(`SELECT * FROM subscriptions ORDER BY created_at ASC, id ASC`).all()
  ) as RawSubscriptionRow[];
  const out: SubscriptionRecord[] = [];
  for (const row of rows) {
    const mapped = mapSubscriptionRow(row);
    if (mapped) {
      out.push(mapped);
    }
  }
  return out;
}

export function getSubscription(db: DbReader, subscriptionId: string): SubscriptionRecord | null {
  const row = db.prepareRead(`SELECT * FROM subscriptions WHERE id = ?`).get(subscriptionId) as
    | RawSubscriptionRow
    | undefined;
  return row ? mapSubscriptionRow(row) : null;
}

export function readSubscriptionDedupeKeyMap(
  db: DbReader,
): Record<string, SubscriptionDedupeState> {
  interface DedupeRowWithCount extends RawSubscriptionDedupeRow {
    dedupe_accepted_count: number | null;
  }
  const rows = db
    .prepareRead(
      `SELECT
         d.subscription_id,
         d.dedupe_key,
         d.inbox_item_id,
         s.dedupe_accepted_count
       FROM (
         SELECT
           subscription_id,
           dedupe_key,
           inbox_item_id,
           event_seq,
           triggered_at,
           rowid,
           ROW_NUMBER() OVER (
             PARTITION BY subscription_id
             ORDER BY event_seq DESC, triggered_at DESC, rowid DESC
           ) AS rn
         FROM subscription_trigger_dedupe
       ) d
       LEFT JOIN subscriptions s ON s.id = d.subscription_id
       WHERE d.rn <= ?
       ORDER BY d.subscription_id ASC, d.event_seq ASC, d.triggered_at ASC, d.rowid ASC`,
    )
    .all(MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS * 2) as DedupeRowWithCount[];

  const bySub = new Map<string, DedupeRowWithCount[]>();
  for (const row of rows) {
    const list = bySub.get(row.subscription_id);
    if (list) {
      list.push(row);
    } else {
      bySub.set(row.subscription_id, [row]);
    }
  }

  const map: Record<string, SubscriptionDedupeState> = {};
  for (const [subscriptionId, subRows] of bySub) {
    const acceptedCount = subRows[0]?.dedupe_accepted_count ?? 0;
    if (acceptedCount <= 0) {
      let bucket: SubscriptionDedupeState | undefined;
      for (const row of subRows) {
        bucket = recordSubscriptionDedupeKey(bucket, row.dedupe_key, row.inbox_item_id);
      }
      if (bucket) {
        map[subscriptionId] = bucket;
      }
      continue;
    }

    const currentSize = ((acceptedCount - 1) % MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS) + 1;
    const previousSize =
      acceptedCount > MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS
        ? MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS
        : 0;
    const relevant = subRows.slice(-(currentSize + previousSize));
    const splitAt = Math.max(0, relevant.length - currentSize);
    const previous: Record<string, string> = {};
    for (const row of relevant.slice(0, splitAt)) {
      previous[row.dedupe_key] = row.inbox_item_id;
    }
    const current: Record<string, string> = {};
    const currentRows = relevant.slice(splitAt);
    for (const row of currentRows) {
      current[row.dedupe_key] = row.inbox_item_id;
    }
    map[subscriptionId] = {
      current,
      currentCount: currentRows.length,
      previous,
    };
  }
  return map;
}
