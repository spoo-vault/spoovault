import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import "fake-indexeddb/auto";
import {
  OfflineCacheDecryptionError,
  OfflineCacheLockedError,
  OfflineCacheQuotaError,
  OfflineVaultCacheService,
  deriveSessionCacheKey,
  type OpfsDirectoryHandle,
  type OpfsFileHandle,
} from "../services/offlineVaultCache.service";
import {
  readDocumentThumbnailCache,
  readVaultPreviewCache,
  writeDocumentThumbnailCache,
  writeVaultPreviewCache,
} from "../services/offline/offlineCache.service";

// ---------------------------------------------------------------------------
// In-memory OPFS mock for deterministic unit testing
// ---------------------------------------------------------------------------

class MockOpfsFileHandle implements OpfsFileHandle {
  readonly kind = "file" as const;
  private data = new Uint8Array(0);

  constructor(public readonly name: string) {}

  async getFile() {
    const snapshot = new Uint8Array(this.data);
    return {
      arrayBuffer: async () => snapshot.buffer,
    };
  }

  async createWritable() {
    let pending = new Uint8Array(0);
    return {
      write: async (chunk: Uint8Array | ArrayBuffer | Blob | string) => {
        if (chunk instanceof Uint8Array) {
          pending = new Uint8Array(chunk);
        } else if (chunk instanceof ArrayBuffer) {
          pending = new Uint8Array(chunk);
        } else if (typeof chunk === "string") {
          pending = new TextEncoder().encode(chunk);
        } else {
          pending = new Uint8Array(await chunk.arrayBuffer());
        }
      },
      close: async () => {
        this.data = pending;
      },
    };
  }
}

class MockOpfsDirectoryHandle implements OpfsDirectoryHandle {
  readonly kind = "directory" as const;
  private readonly dirs = new Map<string, MockOpfsDirectoryHandle>();
  private readonly files = new Map<string, MockOpfsFileHandle>();

  constructor(public readonly name = "root") {}

  async getDirectoryHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<OpfsDirectoryHandle> {
    let dir = this.dirs.get(name);
    if (!dir) {
      if (!options?.create) {
        throw new Error(`Directory not found: ${name}`);
      }
      dir = new MockOpfsDirectoryHandle(name);
      this.dirs.set(name, dir);
    }
    return dir;
  }

  async getFileHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<OpfsFileHandle> {
    let file = this.files.get(name);
    if (!file) {
      if (!options?.create) {
        throw new Error(`File not found: ${name}`);
      }
      file = new MockOpfsFileHandle(name);
      this.files.set(name, file);
    }
    return file;
  }

  async removeEntry(name: string): Promise<void> {
    this.files.delete(name);
    this.dirs.delete(name);
  }

  async *values(): AsyncIterableIterator<OpfsFileHandle | OpfsDirectoryHandle> {
    for (const file of this.files.values()) {
      yield file;
    }
    for (const dir of this.dirs.values()) {
      yield dir;
    }
  }
}

const makeBytes = (length: number, fillByte = 0xab): Uint8Array => {
  const buf = new Uint8Array(length);
  buf.fill(fillByte);
  return buf;
};

describe("OfflineVaultCacheService", () => {
  const originalNavigator = globalThis.navigator;

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(globalThis, "navigator", {
      value: originalNavigator,
      configurable: true,
      writable: true,
    });
  });

  // -------------------------------------------------------------------------
  // 1. Encryption roundtrip (HKDF & PBKDF2)
  // -------------------------------------------------------------------------

  describe("encryption roundtrip", () => {
    it("encrypts and decrypts vault previews and binary thumbnails with HKDF-derived key", async () => {
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        keyDerivation: {
          secret: "session-secret-high-entropy-0xdeadbeef",
          salt: "account-0xabc",
          method: "hkdf",
        },
      });

      const preview = {
        vaultId: 42,
        name: "Family Estate Vault",
        description: "Encrypted wills and deeds",
        documentCount: 7,
        updatedAt: 1_700_000_000_000,
      };

      await cache.cacheVaultPreview(42, preview);
      const raw = await cache.getRawRecord("vault-preview:42");
      expect(raw).not.toBeNull();
      // Stored ciphertext must not contain plaintext strings
      const rawText = new TextDecoder().decode(raw!.ciphertext);
      expect(rawText).not.toContain("Family Estate Vault");
      expect(raw!.iv.byteLength).toBe(12);

      const decryptedPreview = await cache.getVaultPreview(42);
      expect(decryptedPreview).toEqual(preview);

      const thumbBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      await cache.cacheDocumentThumbnail("doc-99", thumbBytes, "image/png");
      const decryptedThumb = await cache.getDocumentThumbnail("doc-99");
      expect(decryptedThumb).not.toBeNull();
      expect(decryptedThumb!.contentType).toBe("image/png");
      expect(Array.from(decryptedThumb!.data)).toEqual(Array.from(thumbBytes));
    });

    it("supports PBKDF2 session key derivation and generates unique IVs per write", async () => {
      const key = await deriveSessionCacheKey({
        secret: "correct horse battery staple",
        salt: "user-salt-1",
        method: "pbkdf2",
        iterations: 10_000,
      });

      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        key,
      });

      await cache.setJson("item-1", { secret: "same-payload" });
      const firstRaw = await cache.getRawRecord("item-1");

      await cache.setJson("item-1", { secret: "same-payload" });
      const secondRaw = await cache.getRawRecord("item-1");

      expect(firstRaw).not.toBeNull();
      expect(secondRaw).not.toBeNull();
      // Random 96-bit IV ensures semantic security across repeated writes
      expect(Array.from(firstRaw!.iv)).not.toEqual(Array.from(secondRaw!.iv));
      expect(Array.from(firstRaw!.ciphertext)).not.toEqual(
        Array.from(secondRaw!.ciphertext)
      );

      const roundtrip = await cache.getJson<{ secret: string }>("item-1");
      expect(roundtrip?.data).toEqual({ secret: "same-payload" });
    });
  });

  // -------------------------------------------------------------------------
  // 2. Wrong-key rejection, tampering & session lock
  // -------------------------------------------------------------------------

  describe("wrong-key rejection and tamper detection", () => {
    it("rejects decryption with a different derived key", async () => {
      const keyA = await deriveSessionCacheKey({
        secret: "session-key-alpha",
        method: "hkdf",
      });
      const keyB = await deriveSessionCacheKey({
        secret: "session-key-beta",
        method: "hkdf",
      });

      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        key: keyA,
      });

      await cache.cacheVaultPreview(1, { vaultId: 1, name: "Private Vault" });

      // Switch to wrong key
      cache.unlockWithKey(keyB);
      await expect(cache.getVaultPreview(1)).rejects.toBeInstanceOf(
        OfflineCacheDecryptionError
      );

      // Re-unlocking with original key restores access
      cache.unlockWithKey(keyA);
      const restored = await cache.getVaultPreview(1);
      expect(restored?.name).toBe("Private Vault");
    });

    it("rejects tampered ciphertext stored in the underlying backend", async () => {
      const opfsRoot = new MockOpfsDirectoryHandle();
      const key = await deriveSessionCacheKey({ secret: "tamper-test-key" });

      const cache = new OfflineVaultCacheService({
        preferredBackend: "opfs",
        opfsRoot,
        key,
      });

      await cache.setBytes("doc-1", makeBytes(32, 0x42));

      // Corrupt the last byte of the OPFS file directly
      const nsDir = await opfsRoot.getDirectoryHandle(
        "spoovault-offline-vault-cache"
      );
      for await (const handle of nsDir.values!()) {
        if (handle.kind === "file") {
          const buf = new Uint8Array(await (await handle.getFile()).arrayBuffer());
          buf[buf.byteLength - 1] ^= 0xff;
          const writable = await handle.createWritable();
          await writable.write(buf.buffer);
          await writable.close();
        }
      }

      await expect(cache.getBytes("doc-1")).rejects.toBeInstanceOf(
        OfflineCacheDecryptionError
      );
    });

    it("throws OfflineCacheLockedError when locked and recovers on unlock", async () => {
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        keyDerivation: { secret: "lock-secret" },
      });

      await cache.setJson("k1", { ok: true });
      cache.lock();
      expect(cache.isLocked()).toBe(true);

      await expect(cache.getJson("k1")).rejects.toBeInstanceOf(
        OfflineCacheLockedError
      );
      await expect(cache.setJson("k2", { ok: false })).rejects.toBeInstanceOf(
        OfflineCacheLockedError
      );

      await cache.unlockWithSecret({ secret: "lock-secret" });
      expect(cache.isLocked()).toBe(false);
      expect((await cache.getJson<{ ok: boolean }>("k1"))?.data).toEqual({
        ok: true,
      });
    });
  });

  // -------------------------------------------------------------------------
  // 3. Strict LRU eviction order
  // -------------------------------------------------------------------------

  describe("strict LRU eviction policy", () => {
    it("evicts least recently used entries when maxEntries is exceeded", async () => {
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        maxEntries: 3,
        keyDerivation: { secret: "lru-secret" },
      });

      await cache.setBytes("a", makeBytes(16, 1));
      await cache.setBytes("b", makeBytes(16, 2));
      await cache.setBytes("c", makeBytes(16, 3));

      // Access "a" so order from LRU -> MRU becomes: b, c, a
      const aEntry = await cache.getBytes("a");
      expect(aEntry).not.toBeNull();
      expect(await cache.keys()).toEqual(["b", "c", "a"]);

      // Inserting "d" must strictly evict "b" (least recently used)
      await cache.setBytes("d", makeBytes(16, 4));
      expect(await cache.has("b")).toBe(false);
      expect(await cache.keys()).toEqual(["c", "a", "d"]);

      // Access "c", then insert "e" -> must evict "a"
      await cache.getBytes("c");
      await cache.setBytes("e", makeBytes(16, 5));
      expect(await cache.has("a")).toBe(false);
      expect(await cache.keys()).toEqual(["d", "c", "e"]);

      const stats = await cache.getStats();
      expect(stats.entryCount).toBe(3);
      expect(stats.evictions).toBe(2);
    });

    it("promotes updated keys to MRU without double-counting entries or bytes", async () => {
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        maxEntries: 2,
        keyDerivation: { secret: "update-secret" },
      });

      const meta1 = await cache.setBytes("x", makeBytes(20, 1));
      await cache.setBytes("y", makeBytes(20, 2));

      // Overwrite "x" -> "x" becomes MRU, "y" becomes LRU
      await cache.setBytes("x", makeBytes(20, 9));
      expect(await cache.keys()).toEqual(["y", "x"]);

      // Insert "z" -> must evict "y", keeping updated "x"
      await cache.setBytes("z", makeBytes(20, 3));
      expect(await cache.has("y")).toBe(false);
      expect(await cache.has("x")).toBe(true);
      expect(await cache.has("z")).toBe(true);

      const stats = await cache.getStats();
      expect(stats.entryCount).toBe(2);
      expect(stats.totalBytes).toBe(meta1.storedBytes * 2);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Size limits (maxBytes)
  // -------------------------------------------------------------------------

  describe("size limits (maxBytes)", () => {
    it("evicts as many LRU entries as needed to stay within maxBytes", async () => {
      // Each 100-byte plaintext -> 12B IV + 116B ciphertext (100 + 16B GCM tag) = 128B stored
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        maxEntries: 100,
        maxBytes: 260, // Fits 2 entries (256B), not 3 (384B)
        keyDerivation: { secret: "size-limit-secret" },
      });

      await cache.setBytes("k1", makeBytes(100, 1));
      await cache.setBytes("k2", makeBytes(100, 2));
      expect((await cache.getStats()).totalBytes).toBe(256);

      // Touch k1 so k2 is LRU
      await cache.getBytes("k1");

      // Insert k3 (128B) -> must evict k2
      await cache.setBytes("k3", makeBytes(100, 3));
      expect(await cache.has("k2")).toBe(false);
      expect(await cache.has("k1")).toBe(true);
      expect(await cache.has("k3")).toBe(true);
      expect((await cache.getStats()).totalBytes).toBeLessThanOrEqual(260);

      // Insert a larger 200B entry (228B stored) -> must evict BOTH k1 and k3
      await cache.setBytes("big", makeBytes(200, 7));
      expect(await cache.keys()).toEqual(["big"]);
      expect((await cache.getStats()).totalBytes).toBe(228);
    });

    it("throws OfflineCacheQuotaError when a single entry exceeds maxBytes", async () => {
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        maxBytes: 64,
        keyDerivation: { secret: "quota-secret" },
      });

      await cache.setBytes("small", makeBytes(10, 1));

      await expect(
        cache.setBytes("too-large", makeBytes(100, 2))
      ).rejects.toBeInstanceOf(OfflineCacheQuotaError);

      // Existing entries remain intact after rejected oversized write
      expect(await cache.has("small")).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Storage backends (OPFS, IndexedDB, graceful Memory fallback)
  // -------------------------------------------------------------------------

  describe("storage backends and persistence", () => {
    it("persists encrypted entries in OPFS and hydrates LRU state across restarts", async () => {
      const opfsRoot = new MockOpfsDirectoryHandle();
      const key = await deriveSessionCacheKey({ secret: "opfs-session-key" });

      const cache1 = new OfflineVaultCacheService({
        preferredBackend: "opfs",
        opfsRoot,
        maxEntries: 5,
        key,
      });

      const backendKind = await cache1.init();
      expect(backendKind).toBe("opfs");

      await cache1.cacheVaultPreview("v-1", { vaultId: "v-1", name: "Vault One" });
      await cache1.cacheDocumentThumbnail("d-1", makeBytes(64, 0x55), "image/webp");

      // Re-instantiate pointing to the same OPFS root
      const cache2 = new OfflineVaultCacheService({
        preferredBackend: "opfs",
        opfsRoot,
        maxEntries: 5,
        key,
      });
      await cache2.init();

      expect((await cache2.getVaultPreview("v-1"))?.name).toBe("Vault One");
      const thumb = await cache2.getDocumentThumbnail("d-1");
      expect(thumb?.data.byteLength).toBe(64);
      expect(thumb?.contentType).toBe("image/webp");
    });

    it("persists encrypted entries in IndexedDB via fake-indexeddb", async () => {
      const idbFactory = new IDBFactory();
      const key = await deriveSessionCacheKey({ secret: "idb-session-key" });

      const cache1 = new OfflineVaultCacheService({
        preferredBackend: "indexeddb",
        idbFactory,
        namespace: "test-idb-cache",
        key,
      });

      expect(await cache1.init()).toBe("indexeddb");
      await cache1.cacheVaultPreview(7, { vaultId: 7, name: "IDB Vault" });
      await cache1.close();

      const cache2 = new OfflineVaultCacheService({
        preferredBackend: "indexeddb",
        idbFactory,
        namespace: "test-idb-cache",
        key,
      });

      expect(await cache2.init()).toBe("indexeddb");
      expect((await cache2.getVaultPreview(7))?.name).toBe("IDB Vault");
      await cache2.close();
    });

    it("falls back gracefully to in-memory storage when OPFS and IndexedDB are unavailable", async () => {
      vi.stubGlobal("navigator", { onLine: true });
      vi.stubGlobal("indexedDB", undefined);

      const cache = new OfflineVaultCacheService({
        preferredBackend: "auto",
        keyDerivation: { secret: "fallback-secret" },
      });

      expect(await cache.init()).toBe("memory");
      await cache.setJson("offline-key", { ready: true });
      expect((await cache.getJson<{ ready: boolean }>("offline-key"))?.data).toEqual({
        ready: true,
      });
    });
  });

  // -------------------------------------------------------------------------
  // 6. Offline retrieval & TTL expiry
  // -------------------------------------------------------------------------

  describe("offline retrieval and TTL", () => {
    it("serves cached previews with zero network calls when offline (cache-first)", async () => {
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        keyDerivation: { secret: "offline-retrieval-key" },
      });

      const fetcher = vi.fn().mockResolvedValue({ title: "Encrypted Deed", pages: 4 });

      // Online: populates cache
      vi.stubGlobal("navigator", { onLine: true });
      const liveResult = await cache.getOrFetchJson("preview:deed", fetcher);
      expect(liveResult.source).toBe("network");
      expect(liveResult.data).toEqual({ title: "Encrypted Deed", pages: 4 });
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Go offline: instant retrieval from encrypted cache without calling fetcher
      vi.stubGlobal("navigator", { onLine: false });
      const offlineResult = await cache.getOrFetchJson("preview:deed", fetcher);
      expect(offlineResult.source).toBe("cache");
      expect(offlineResult.data).toEqual({ title: "Encrypted Deed", pages: 4 });
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("falls back to encrypted cache on network failure in network-first mode", async () => {
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        keyDerivation: { secret: "network-first-key" },
      });

      const thumbPayload = makeBytes(48, 0x77);
      await cache.setBytes("thumb:doc-1", thumbPayload, {
        kind: "document-thumbnail",
        contentType: "image/webp",
      });

      vi.stubGlobal("navigator", { onLine: true });
      const failingFetch = vi.fn().mockRejectedValue(new Error("Failed to fetch"));

      const fallback = await cache.getOrFetchBytes("thumb:doc-1", failingFetch, {
        strategy: "network-first",
      });
      expect(fallback.source).toBe("cache");
      expect(Array.from(fallback.data.data)).toEqual(Array.from(thumbPayload));
    });

    it("expires entries past their TTL", async () => {
      let currentTime = 1_000_000;
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        defaultTtlMs: 5_000,
        now: () => currentTime,
        keyDerivation: { secret: "ttl-secret" },
      });

      await cache.setJson("ephemeral", { ok: true });
      expect((await cache.getJson("ephemeral"))?.data).toEqual({ ok: true });

      currentTime += 5_001;
      expect(await cache.getJson("ephemeral")).toBeNull();
      expect(await cache.has("ephemeral")).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 7. Integration with offlineCache.service.ts helpers
  // -------------------------------------------------------------------------

  describe("offlineCache.service integration", () => {
    it("reads and writes encrypted vault previews and thumbnails via offlineCache helpers", async () => {
      const cache = new OfflineVaultCacheService({
        preferredBackend: "memory",
        keyDerivation: { secret: "integration-key" },
      });

      await writeVaultPreviewCache(
        101,
        { vaultId: 101, name: "Integrated Vault", documentCount: 3 },
        undefined,
        cache
      );
      const preview = await readVaultPreviewCache(101, cache);
      expect(preview?.name).toBe("Integrated Vault");
      expect(preview?.documentCount).toBe(3);

      const bytes = makeBytes(32, 0x33);
      await writeDocumentThumbnailCache(505, bytes, "image/jpeg", undefined, cache);
      const thumb = await readDocumentThumbnailCache(505, cache);
      expect(thumb?.contentType).toBe("image/jpeg");
      expect(Array.from(thumb!.data)).toEqual(Array.from(bytes));
    });
  });
});
