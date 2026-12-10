import { FieldValue, type Firestore } from "@google-cloud/firestore";
import { decideRateLimit } from "./rate-limit";

const WINDOW_MS = 60_000;
const SHARDS = 60;
const REQUESTS_PER_SHARD = 1200 / SHARDS;
const MAX_TRACKED_WINDOWS = 1000;

// Full shards stay full for the rest of the window. This local state only
// avoids redundant Firestore reads; all admissions still require a commit.
const fullShardsByStore = new WeakMap<Firestore, Map<string, Set<number>>>();

export async function checkApiKeyRateLimit(db: Firestore, keyId: string, nowMs: number) {
  const { windowStart, retryAfterSeconds } = decideRateLimit(0, nowMs, REQUESTS_PER_SHARD, WINDOW_MS);
  const windowId = `avatar-read-key:${keyId}:${windowStart}`;
  let windows = fullShardsByStore.get(db);
  if (!windows) {
    windows = new Map();
    fullShardsByStore.set(db, windows);
  }
  let fullShards = windows.get(windowId);
  if (!fullShards) {
    if (windows.size === MAX_TRACKED_WINDOWS) {
      windows.delete(windows.keys().next().value!);
    }
    fullShards = new Set();
    windows.set(windowId, fullShards);
  }

  const start = Math.floor(Math.random() * SHARDS);
  for (let offset = 0; offset < SHARDS && fullShards.size < SHARDS; offset++) {
    const shard = (start + offset) % SHARDS;
    if (fullShards.has(shard)) continue;

    const ref = db.collection("rateLimits").doc(`${windowId}:${shard}`);
    const count = await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      const count = Number(snapshot.get("count") ?? 0);
      if (count < REQUESTS_PER_SHARD) {
        transaction.set(ref, {
          count: count + 1,
          updatedAt: FieldValue.serverTimestamp(),
          expiresAt: new Date(windowStart + WINDOW_MS * 2)
        }, { merge: true });
      }
      return count;
    });

    if (count >= REQUESTS_PER_SHARD - 1 && !fullShards.has(shard)) {
      fullShards.add(shard);
      if (fullShards.size === SHARDS) console.warn("Avatar lookup rate limit exhausted");
    }
    if (count < REQUESTS_PER_SHARD) return { allowed: true, retryAfterSeconds: 0 };
  }

  return { allowed: false, retryAfterSeconds };
}
