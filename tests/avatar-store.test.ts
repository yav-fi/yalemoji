import { expect, it, vi } from "vitest";
import type { Firestore } from "@google-cloud/firestore";
import { checkApiKeyReadRateLimit, commitAvatarVersion } from "@/lib/avatar-store";
import { createInitialSelections } from "@/config/avatar-options";

it("enforces one distributed API-key quota across shards and resets each minute", async () => {
  const counts = new Map<string, number>();
  const store = {
    collection: () => ({ doc: (id: string) => id }),
    runTransaction: async (run: (transaction: {
      get: (id: string) => { get: () => number | undefined };
      set: (id: string, data: { count: number }) => void;
    }) => Promise<number>) => run({
      get: (id) => ({ get: () => counts.get(id) }),
      set: (id, { count }) => counts.set(id, count)
    })
  };
  const instances = [store, { ...store }] as unknown as Firestore[];
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (let i = 0; i < 1200; i++) {
      const decision = await checkApiKeyReadRateLimit("key", 1_000, instances[i % 2]);
      expect(decision.allowed).toBe(true);
    }
    expect(counts.size).toBe(60);
    for (const db of instances) {
      await expect(checkApiKeyReadRateLimit("key", 1_000, db))
        .resolves.toEqual({ allowed: false, retryAfterSeconds: 59 });
    }
    expect(warn).toHaveBeenCalledWith("Avatar lookup rate limit exhausted");
    await expect(checkApiKeyReadRateLimit("other", 1_000, instances[0]))
      .resolves.toMatchObject({ allowed: true });
    await expect(checkApiKeyReadRateLimit("key", 60_000, instances[0]))
      .resolves.toMatchObject({ allowed: true });
  } finally {
    warn.mockRestore();
  }
});

it.each([false, true])("saves the version and only promotes it when requested (%s)", async (setAsCurrent) => {
  const versionRef = { path: "users/abc123/avatars/2" };
  const userRef = { path: "users/abc123", collection: () => ({ doc: () => versionRef }) };
  const set = vi.fn();
  const transaction = { get: async () => ({ exists: true, get: () => 1 }), set };
  const db = {
    collection: () => ({ doc: () => userRef }),
    runTransaction: async (callback: (value: typeof transaction) => Promise<void>) => callback(transaction)
  } as unknown as Firestore;
  await commitAvatarVersion("abc123", 2, {
    avatarId: "id", setAsCurrent,
    config: { selections: createInitialSelections(), accessories: {}, facialHairId: null,
      skinPaletteId: "1", hairPaletteId: "1", backgroundId: "solid-1", skinColorPosition: 0.51 },
    pngUrl: "png", svgUrl: "svg", backgroundUrl: "background", name: "Untitled 2"
  }, db);
  expect(set).toHaveBeenCalledWith(versionRef, expect.objectContaining({ config: expect.objectContaining({ skinColorPosition: 0.51 }) }), { merge: true });
  const promotions = set.mock.calls.filter(([ref]) => ref === userRef);
  expect(promotions).toHaveLength(setAsCurrent ? 1 : 0);
});
