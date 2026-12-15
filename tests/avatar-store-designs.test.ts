import { FieldValue, type Firestore } from "@google-cloud/firestore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearCurrentAvatar,
  commitAvatarVersion,
  deleteDesign,
  getAvatarId,
  getCurrentAvatar,
  getCurrentAvatars,
  getHairSelections,
  getDesign,
  makeDesignCurrent,
  renameDesign
} from "@/lib/avatar-store";

type Data = Record<string, unknown>;

function fakeFirestore(initial: Record<string, Data> = {}) {
  const docs = new Map<string, Data>(Object.entries(initial));

  function snapshot(path: string) {
    const data = docs.get(path);
    return {
      exists: data !== undefined,
      id: path.split("/").at(-1)!,
      get: (field: string) => data?.[field],
      data: () => data
    };
  }

  function doc(path: string) {
    return {
      path,
      get: async () => snapshot(path),
      update: async (patch: Data) => {
        const data = docs.get(path);
        if (!data) throw Object.assign(new Error("NOT_FOUND"), { code: 5 });
        docs.set(path, { ...data, ...patch });
      },
      delete: async () => {
        docs.delete(path);
      },
      collection: (name: string) => collection(`${path}/${name}`)
    };
  }

  function collection(path: string) {
    const count = (limit = Infinity) => ({
      get: async () => ({
        data: () => ({
          count: Math.min(limit, [...docs.keys()].filter(
            (key) => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes("/")
          ).length)
        })
      })
    });
    return {
      doc: (id: string) => doc(`${path}/${id}`),
      count,
      limit: (limit: number) => ({ count: () => count(limit) })
    };
  }

  const db = {
    collection,
    getAll: vi.fn(async (...refs: ReturnType<typeof doc>[]) => Promise.all(refs.filter((ref) => "get" in ref).map((ref) => ref.get()))),
    runTransaction: async <T,>(
      run: (transaction: {
        get: (ref: { get: () => Promise<unknown> }) => Promise<unknown>;
        delete: (ref: { path: string }) => void;
        set: (ref: { path: string }, data: Data, options?: { merge?: boolean }) => void;
        update: (ref: { path: string }, patch: Data) => void;
      }) => Promise<T>
    ) =>
      run({
        get: (ref) => ref.get(),
        delete: (ref) => {
          docs.delete(ref.path);
        },
        set: (ref, data, options) => {
          docs.set(ref.path, options?.merge ? { ...docs.get(ref.path), ...data } : data);
        },
        update: (ref, patch) => {
          const data = { ...docs.get(ref.path), ...patch };
          for (const [key, value] of Object.entries(patch)) {
            if (value === FieldValue.delete()) delete data[key];
          }
          docs.set(ref.path, data);
        }
      })
  };

  return { db: db as unknown as Firestore, docs, getAll: db.getAll };
}

const version = {
  config: { selections: {} },
  pngUrl: "https://example.test/avatar.png",
  svgUrl: "https://example.test/avatar.svg",
  backgroundUrl: "https://example.test/background.svg"
};

function savedVersions(count: number) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`users/abc123/avatars/${index + 1}`, version])
  );
}

it("reads only current hair selections and omits missing data", async () => {
  const field = "config.selections.hair";
  const { db, getAll } = fakeFirestore({
    "users/abc123/avatars/1": { [field]: "hair1" },
    "users/abc123/avatars/2": { [field]: null },
    "users/xyz9/avatars/2": { [field]: "hair2" }
  });
  const avatar = { ...version, version: 2 };
  const avatars = new Map([["abc123", avatar], ["xyz9", avatar], ["missing", avatar], ["none", null]]);
  expect(await getHairSelections(avatars, db)).toEqual({ abc123: false, xyz9: true });
  expect(getAll).toHaveBeenCalledTimes(1);
  expect(getAll.mock.calls[0].at(-1)).toEqual({ fieldMask: [field] });
});

describe("current avatar cache", () => {
  const current = { avatarVersion: 1, ...version };

  afterEach(() => vi.restoreAllMocks());

  it("coalesces overlapping batches and single lookups, caching only existing avatars for five minutes", async () => {
    const { db, docs, getAll } = fakeFirestore({ "users/abc123": current });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const first = getCurrentAvatars(["abc123", "xyz9"], db);
    const overlap = getCurrentAvatars(["xyz9", "abc123"], db);
    const single = getCurrentAvatar("abc123", db);
    expect(getAll).toHaveBeenCalledTimes(1);
    const [batch, reversed, avatar] = await Promise.all([first, overlap, single]);
    expect(avatar?.version).toBe(1);
    expect([...batch]).toEqual([["abc123", avatar], ["xyz9", null]]);
    expect([...reversed]).toEqual([["xyz9", null], ["abc123", avatar]]);

    docs.set("users/abc123", { ...current, avatarVersion: 2 });
    docs.set("users/xyz9", current);
    now.mockReturnValue(300_999);
    await expect(getCurrentAvatar("abc123", db)).resolves.toBe(avatar);
    await expect(getCurrentAvatar("xyz9", db)).resolves.toMatchObject({ version: 1 });
    now.mockReturnValue(301_000);
    await expect(getCurrentAvatar("abc123", db)).resolves.toMatchObject({ version: 2 });
  });

  it("retries failed reads and never logs the underlying error", async () => {
    const { db, getAll } = fakeFirestore({ "users/abc123": current });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    getAll.mockRejectedValueOnce(Object.assign(new Error("sensitive metadata"), { code: 4 }));
    const batch = getCurrentAvatars(["abc123", "xyz9"], db);
    const single = getCurrentAvatar("abc123", db);
    const results = await Promise.allSettled([batch, single]);
    expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(log.mock.calls).toEqual([["Avatar lookup: Firestore timeout"]]);
    await expect(getCurrentAvatar("abc123", db)).resolves.toMatchObject({ version: 1 });
  });

  it("does not let an in-flight read repopulate the cache after a write", async () => {
    const { db, getAll } = fakeFirestore({ "users/abc123": current, ...savedVersions(2) });
    const read = getAll.getMockImplementation()!;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    getAll.mockImplementationOnce(async (...refs) => {
      const snapshots = await read(...refs);
      await blocked;
      return snapshots;
    });
    const stale = getCurrentAvatars(["abc123", "xyz9"], db);
    await expect(makeDesignCurrent("abc123", 2, db)).resolves.toBe("ok");
    release();
    expect((await stale).get("abc123")?.version).toBe(1);
    await expect(getCurrentAvatar("abc123", db)).resolves.toMatchObject({ version: 2 });
  });
});

describe("design store functions", () => {
  beforeEach(() => {
    process.env.YALEMOJI_ASSET_ID_SECRET = "test-secret";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("deleteDesign", () => {
    it("returns not_found for a missing design and marks nothing", async () => {
      const { db } = fakeFirestore({ "users/abc123": { avatarVersion: 5 } });
      const mark = vi.fn(async () => {});

      await expect(deleteDesign("abc123", 4, db, mark)).resolves.toBe("not_found");
      expect(mark).not.toHaveBeenCalled();
    });

    it("refuses to remove the current design", async () => {
      const { db, docs } = fakeFirestore({
        "users/abc123": { avatarVersion: 5 },
        "users/abc123/avatars/5": version
      });
      const mark = vi.fn(async () => {});

      await expect(deleteDesign("abc123", 5, db, mark)).resolves.toBe("current");
      expect(docs.has("users/abc123/avatars/5")).toBe(true);
      expect(mark).not.toHaveBeenCalled();
    });

    it("removes a design that isn't current and marks its files", async () => {
      const { db, docs } = fakeFirestore({
        "users/abc123": { avatarVersion: 5 },
        "users/abc123/avatars/4": version
      });
      const mark = vi.fn(async () => {});

      await expect(deleteDesign("abc123", 4, db, mark)).resolves.toBe("ok");
      expect(docs.has("users/abc123/avatars/4")).toBe(false);
      expect(mark).toHaveBeenCalledTimes(1);
      expect(mark).toHaveBeenCalledWith(getAvatarId("abc123"), 4);
    });

    it("still succeeds when marking fails, and logs it", async () => {
      const { db } = fakeFirestore({
        "users/abc123": { avatarVersion: 5 },
        "users/abc123/avatars/4": version
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const mark = vi.fn(async () => {
        throw new Error("storage down");
      });

      await expect(deleteDesign("abc123", 4, db, mark)).resolves.toBe("ok");
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: "asset_mark_failed", version: 4 })
      );
    });
  });

  describe("makeDesignCurrent", () => {
    const user = {
      avatarVersion: 5,
      versionCounter: 5,
      pngUrl: "https://example.test/5/avatar.png",
      svgUrl: "https://example.test/5/avatar.svg",
      backgroundUrl: "https://example.test/5/background.svg"
    };

    it("points the live avatar at an older design's existing files", async () => {
      const { db, docs } = fakeFirestore({
        "users/abc123": user,
        "users/abc123/avatars/2": version
      });

      await expect(makeDesignCurrent("abc123", 2, db)).resolves.toBe("ok");
      expect(docs.get("users/abc123")).toMatchObject({
        avatarVersion: 2,
        versionCounter: 5,
        pngUrl: version.pngUrl,
        svgUrl: version.svgUrl,
        backgroundUrl: version.backgroundUrl
      });
    });

    it("returns not_found for a missing design and changes nothing", async () => {
      const { db, docs } = fakeFirestore({ "users/abc123": user });

      await expect(makeDesignCurrent("abc123", 2, db)).resolves.toBe("not_found");
      expect(docs.get("users/abc123")).toEqual(user);
    });

    it("treats a damaged design as not found", async () => {
      const { db, docs } = fakeFirestore({
        "users/abc123": user,
        "users/abc123/avatars/2": { config: { selections: {} }, pngUrl: version.pngUrl }
      });

      await expect(makeDesignCurrent("abc123", 2, db)).resolves.toBe("not_found");
      expect(docs.get("users/abc123")).toEqual(user);
    });

    it("succeeds without writing when the design is already current", async () => {
      const { db, docs } = fakeFirestore({
        "users/abc123": user,
        "users/abc123/avatars/5": version
      });

      await expect(makeDesignCurrent("abc123", 5, db)).resolves.toBe("ok");
      expect(docs.get("users/abc123")).toEqual(user);
    });
  });

  it("refuses to clear the live avatar when the user has nine saved designs", async () => {
    const user = { avatarVersion: 5, versionCounter: 20 };
    const { db, docs } = fakeFirestore({
      "users/abc123": user,
      ...savedVersions(9),
      "users/other/avatars/1": version
    });

    await expect(clearCurrentAvatar("abc123", db)).resolves.toBe("insufficient_designs");
    expect(docs.get("users/abc123")).toEqual(user);
  });

  it("clears the live avatar with ten saved designs and preserves them for reactivation", async () => {
    const { config, ...urls } = version;
    const { db, docs } = fakeFirestore({
      "users/abc123": { avatarVersion: 5, versionCounter: 10, ...urls },
      ...savedVersions(10),
      "users/abc123/avatars/2": { ...version, name: "Older design" }
    });

    await expect(getCurrentAvatar("abc123", db)).resolves.toEqual({ version: 5, ...urls });
    await expect(clearCurrentAvatar("abc123", db)).resolves.toBe("ok");
    await expect(clearCurrentAvatar("abc123", db)).resolves.toBe("ok");

    await expect(getCurrentAvatar("abc123", db)).resolves.toBeNull();
    const user = docs.get("users/abc123");
    expect(user).toMatchObject({ versionCounter: 10 });
    for (const field of ["avatarVersion", ...Object.keys(urls)]) {
      expect(user).not.toHaveProperty(field);
    }
    expect(docs.get("users/abc123/avatars/5")).toEqual({ config, ...urls });
    expect(docs.get("users/abc123/avatars/2")).toEqual({ ...version, name: "Older design" });

    await expect(makeDesignCurrent("abc123", 5, db)).resolves.toBe("ok");
    await expect(getCurrentAvatar("abc123", db)).resolves.toEqual({ version: 5, ...urls });
  });

  describe("the editor's checkmark save (commitAvatarVersion)", () => {
    const save = (setAsCurrent: boolean) => ({
      avatarId: "aid",
      setAsCurrent,
      config: { selections: {} } as never,
      pngUrl: "https://example.test/6/avatar.png",
      svgUrl: "https://example.test/6/avatar.svg",
      backgroundUrl: "https://example.test/6/background.svg",
      name: "Untitled 3"
    });

    it("adds a named design and makes it current, even after an older one was made current", async () => {
      // Version 2 was made current from the Designs page while 5 already existed.
      const { db, docs } = fakeFirestore({
        "users/abc123": { avatarVersion: 2, versionCounter: 5 },
        "users/abc123/avatars/2": version
      });

      await commitAvatarVersion("abc123", 6, save(true), db);

      expect(docs.get("users/abc123/avatars/6")).toMatchObject({ name: "Untitled 3" });
      expect(docs.get("users/abc123")).toMatchObject({
        avatarVersion: 6,
        pngUrl: "https://example.test/6/avatar.png"
      });
    });

    it("adds a named design without making it current when asked not to", async () => {
      const { db, docs } = fakeFirestore({
        "users/abc123": { avatarVersion: 2, versionCounter: 5 },
        "users/abc123/avatars/2": version
      });

      await commitAvatarVersion("abc123", 6, save(false), db);

      expect(docs.get("users/abc123/avatars/6")).toMatchObject({ name: "Untitled 3" });
      expect(docs.get("users/abc123")).toMatchObject({ avatarVersion: 2 });
    });
  });

  describe("renameDesign", () => {
    it("renames an existing design", async () => {
      const { db, docs } = fakeFirestore({ "users/abc123/avatars/4": version });

      await expect(renameDesign("abc123", 4, "Beach day", db)).resolves.toBe("ok");
      expect(docs.get("users/abc123/avatars/4")).toMatchObject({ name: "Beach day" });
    });

    it("returns not_found without creating the document", async () => {
      const { db, docs } = fakeFirestore();

      await expect(renameDesign("abc123", 4, "Beach day", db)).resolves.toBe("not_found");
      expect(docs.has("users/abc123/avatars/4")).toBe(false);
    });
  });

  describe("getDesign", () => {
    it("returns the design with its display name", async () => {
      const { db } = fakeFirestore({ "users/abc123/avatars/4": version });

      await expect(getDesign("abc123", 4, db)).resolves.toEqual({
        version: 4,
        name: "Untitled 4",
        config: version.config
      });
    });

    it("returns null for a document with no config", async () => {
      const { db } = fakeFirestore({
        "users/abc123/avatars/4": { pngUrl: version.pngUrl, backgroundUrl: version.backgroundUrl }
      });

      await expect(getDesign("abc123", 4, db)).resolves.toBeNull();
    });
  });
});
