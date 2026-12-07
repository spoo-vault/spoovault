/**
 * Encrypted Offline Vault Cache Service (OPFS / IndexedDB / In-Memory fallback).
 *
 * Stores encrypted vault previews and document thumbnails locally for instant
 * zero-latency loading when offline.
 *
 * Security model:
 * - Every entry is encrypted with Web Crypto AES-256-GCM using a session-derived
 *   non-extractable CryptoKey (HKDF-SHA256 or PBKDF2-SHA256).
 * - Each write generates a fresh 96-bit cryptographically random IV.
 * - Additional Authenticated Data (AAD) binds the ciphertext to the cache
 *   namespace, entry key, and entry kind to prevent cross-entry substitution.
 * - Locking the session drops the in-memory CryptoKey reference so cached
 *   ciphertexts remain unreadable until re-authenticated.
 *
 * Storage tiers (auto-selected with graceful fallback):
 *   1. Origin Private File System (OPFS) via `navigator.storage.getDirectory()`
 *   2. IndexedDB via `idb`
 *   3. In-memory `Map` fallback for restricted/non-browser environments
 *
 * Eviction:
 * - Strict Least Recently Used (LRU) eviction bounded by both `maxEntries` and
 *   `maxBytes`, using a monotonic logical access counter for deterministic
 *   ordering even within the same millisecond.
 */

import { openDB, type DBSchema, type IDBPDatabase } from "idb";

const NETWORK_ERROR_PATTERNS: RegExp[] = [
  /failed to fetch/i,
  /networkerror/i,
  /network request failed/i,
  /network error/i,
  /load failed/i,
  /err_network/i,
  /err_internet_disconnected/i,
  /enetunreach/i,
  /net::/,
];

const isBrowserOnline = (): boolean => {
  if (typeof navigator === "undefined") return true;
  return navigator.onLine !== false;
};

const isConnectivityError = (error: unknown): boolean => {
  if (!isBrowserOnline()) return true;
  if (!error) return false;
  const message =
    typeof error === "string"
      ? error
      : (error as Error)?.message ?? "";
  return Boolean(message) && NETWORK_ERROR_PATTERNS.some((p) => p.test(message));
};

// ---------------------------------------------------------------------------
// Constants & Defaults
// ---------------------------------------------------------------------------

export const DEFAULT_CACHE_NAMESPACE = "spoovault-offline-vault-cache";
export const DEFAULT_MAX_ENTRIES = 200;
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_PBKDF2_ITERATIONS = 100_000;

const AES_GCM_IV_BYTES = 12;
const DEFAULT_KDF_SALT = "spoovault-offline-vault-cache-salt-v1";
const DEFAULT_HKDF_INFO = "spoovault-offline-vault-cache-aes256gcm-v1";
const AAD_PREFIX = "spoovault-offline-cache-v1";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class OfflineCacheDecryptionError extends Error {
  readonly code = "OFFLINE_CACHE_DECRYPTION_FAILED" as const;

  constructor(
    public readonly cacheKey: string,
    message = `Failed to decrypt offline cache entry "${cacheKey}" (wrong key or tampered ciphertext)`
  ) {
    super(message);
    this.name = "OfflineCacheDecryptionError";
  }
}

export class OfflineCacheQuotaError extends Error {
  readonly code = "OFFLINE_CACHE_QUOTA_EXCEEDED" as const;

  constructor(
    public readonly requiredBytes: number,
    public readonly maxBytes: number,
    message = `Entry size (${requiredBytes} bytes) exceeds offline cache maxBytes limit (${maxBytes} bytes)`
  ) {
    super(message);
    this.name = "OfflineCacheQuotaError";
  }
}

export class OfflineCacheLockedError extends Error {
  readonly code = "OFFLINE_CACHE_LOCKED" as const;

  constructor(
    message = "Offline vault cache is locked — unlock with a session key before accessing encrypted entries"
  ) {
    super(message);
    this.name = "OfflineCacheLockedError";
  }
}

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type CacheBackendKind = "opfs" | "indexeddb" | "memory";

export type CacheEntryKind =
  | "vault-preview"
  | "document-thumbnail"
  | "document-preview"
  | "blob";

export type KeyDerivationMethod = "hkdf" | "pbkdf2";

export interface KeyDerivationOptions {
  /** Session secret (wallet-derived key bytes, session token, or passphrase). */
  secret: string | Uint8Array;
  /** Domain/session salt (defaults to a versioned domain-separated salt). */
  salt?: string | Uint8Array;
  /** KDF algorithm: "hkdf" (default, for high-entropy secrets) or "pbkdf2" (for passphrases). */
  method?: KeyDerivationMethod;
  /** PBKDF2 iteration count (only used when method === "pbkdf2"). */
  iterations?: number;
  /** HKDF info context (only used when method === "hkdf"). */
  info?: string | Uint8Array;
}

/**
 * Minimal structural interfaces for Origin Private File System (OPFS) handles.
 * Compatible with the browser File System Access / OPFS API while remaining
 * strictly typed across TypeScript DOM lib versions and easily mockable in tests.
 */
export interface OpfsWritableStream {
  write(data: ArrayBuffer | Blob | string): Promise<void>;
  close(): Promise<void>;
}

export interface OpfsFileHandle {
  readonly kind?: "file";
  readonly name?: string;
  getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;
  createWritable(): Promise<OpfsWritableStream>;
}

export interface OpfsDirectoryHandle {
  readonly kind?: "directory";
  readonly name?: string;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<OpfsDirectoryHandle>;
  getFileHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<OpfsFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values?(): AsyncIterableIterator<OpfsFileHandle | OpfsDirectoryHandle>;
}

export interface OfflineVaultCacheConfig {
  /** Maximum number of cached entries before LRU eviction triggers. */
  maxEntries?: number;
  /** Maximum total encrypted bytes stored before LRU eviction triggers. */
  maxBytes?: number;
  /** Optional default time-to-live in milliseconds for newly cached entries. */
  defaultTtlMs?: number;
  /** Storage backend preference (default "auto": OPFS -> IndexedDB -> memory). */
  preferredBackend?: "auto" | CacheBackendKind;
  /** Logical namespace / OPFS directory / IndexedDB database name. */
  namespace?: string;
  /** Pre-derived AES-GCM CryptoKey. */
  key?: CryptoKey;
  /** Key derivation parameters used to lazily derive the session key. */
  keyDerivation?: KeyDerivationOptions;
  /** Injected OPFS root handle (for testing or custom mounts). */
  opfsRoot?: OpfsDirectoryHandle;
  /** Injected IDBFactory (for testing with fake-indexeddb). */
  idbFactory?: IDBFactory;
  /** Optional clock override (defaults to `Date.now`). */
  now?: () => number;
}

export interface CachePutOptions {
  kind?: CacheEntryKind;
  contentType?: string;
  ttlMs?: number;
  metadata?: Record<string, string | number | boolean>;
}

export interface CacheEntryMeta {
  key: string;
  kind: CacheEntryKind;
  contentType: string;
  plaintextBytes: number;
  storedBytes: number;
  createdAt: number;
  lastAccessedAt: number;
  accessSeq: number;
  expiresAt?: number;
  metadata?: Record<string, string | number | boolean>;
}

export interface EncryptedCacheRecord extends CacheEntryMeta {
  iv: Uint8Array;
  ciphertext: Uint8Array;
}

export interface VaultPreviewPayload {
  vaultId: string | number;
  name: string;
  description?: string;
  documentCount?: number;
  updatedAt?: number;
  thumbnailKey?: string;
  [extra: string]: unknown;
}

export interface CachedBinaryEntry {
  data: Uint8Array;
  contentType: string;
  meta: CacheEntryMeta;
}

export interface CachedJsonEntry<T> {
  data: T;
  meta: CacheEntryMeta;
}

export interface OfflineCacheStats {
  backend: CacheBackendKind;
  entryCount: number;
  totalBytes: number;
  maxEntries: number;
  maxBytes: number;
  hits: number;
  misses: number;
  evictions: number;
  locked: boolean;
}

export interface GetOrFetchOptions {
  /** "cache-first" (instant zero-latency default) or "network-first" (live with offline fallback). */
  strategy?: "cache-first" | "network-first";
  putOptions?: CachePutOptions;
}

export interface OfflineFetchResult<T> {
  data: T;
  source: "cache" | "network";
}

// ---------------------------------------------------------------------------
// Web Crypto Helpers
// ---------------------------------------------------------------------------

const getWebCrypto = (): Crypto => {
  const cryptoObj =
    (typeof globalThis !== "undefined" ? globalThis.crypto : undefined) ??
    (typeof window !== "undefined" ? window.crypto : undefined);
  if (!cryptoObj?.subtle) {
    throw new Error("Web Crypto API (crypto.subtle) is not available");
  }
  return cryptoObj;
};

const toBytes = (input: string | Uint8Array): Uint8Array =>
  typeof input === "string" ? textEncoder.encode(input) : input;

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
};

const cloneBytes = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
};

/**
 * Derive a non-extractable AES-256-GCM CryptoKey from session key material
 * using either HKDF-SHA256 (default for high-entropy session keys) or
 * PBKDF2-SHA256 (for user passphrases).
 */
export const deriveSessionCacheKey = async (
  options: KeyDerivationOptions
): Promise<CryptoKey> => {
  const webCrypto = getWebCrypto();
  const secretBytes = toBytes(options.secret);
  if (secretBytes.byteLength === 0) {
    throw new Error("Session key material must not be empty");
  }

  const saltBytes = toBytes(options.salt ?? DEFAULT_KDF_SALT);
  const method: KeyDerivationMethod = options.method ?? "hkdf";

  if (method === "pbkdf2") {
    const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
    if (!Number.isInteger(iterations) || iterations < 1) {
      throw new Error("PBKDF2 iterations must be a positive integer");
    }
    const baseKey = await webCrypto.subtle.importKey(
      "raw",
      toArrayBuffer(secretBytes),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    return webCrypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: toArrayBuffer(saltBytes),
        iterations,
        hash: "SHA-256",
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  const infoBytes = toBytes(options.info ?? DEFAULT_HKDF_INFO);
  const baseKey = await webCrypto.subtle.importKey(
    "raw",
    toArrayBuffer(secretBytes),
    "HKDF",
    false,
    ["deriveKey"]
  );
  return webCrypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(saltBytes),
      info: toArrayBuffer(infoBytes),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
};

const buildAad = (
  namespace: string,
  key: string,
  kind: CacheEntryKind
): ArrayBuffer =>
  toArrayBuffer(textEncoder.encode(`${AAD_PREFIX}:${namespace}:${key}:${kind}`));

const encryptPayload = async (
  key: CryptoKey,
  plaintext: Uint8Array,
  aad: ArrayBuffer
): Promise<{ iv: Uint8Array; ciphertext: Uint8Array }> => {
  const webCrypto = getWebCrypto();
  const iv = webCrypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
  const encryptedBuffer = await webCrypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: aad,
    },
    key,
    toArrayBuffer(plaintext)
  );
  return {
    iv,
    ciphertext: new Uint8Array(encryptedBuffer),
  };
};

const decryptPayload = async (
  key: CryptoKey,
  cacheKey: string,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  aad: ArrayBuffer
): Promise<Uint8Array> => {
  const webCrypto = getWebCrypto();
  try {
    const plainBuffer = await webCrypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: aad,
      },
      key,
      toArrayBuffer(ciphertext)
    );
    return new Uint8Array(plainBuffer);
  } catch {
    throw new OfflineCacheDecryptionError(cacheKey);
  }
};

// ---------------------------------------------------------------------------
// Storage Backend Abstraction
// ---------------------------------------------------------------------------

export interface OfflineCacheBackend {
  readonly kind: CacheBackendKind;
  get(key: string): Promise<EncryptedCacheRecord | null>;
  put(record: EncryptedCacheRecord): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  listAll(): Promise<EncryptedCacheRecord[]>;
  close?(): Promise<void>;
}

const cloneRecord = (record: EncryptedCacheRecord): EncryptedCacheRecord => ({
  ...record,
  metadata: record.metadata ? { ...record.metadata } : undefined,
  iv: cloneBytes(record.iv),
  ciphertext: cloneBytes(record.ciphertext),
});

// 1. In-Memory Backend ------------------------------------------------------

export class MemoryCacheBackend implements OfflineCacheBackend {
  readonly kind: CacheBackendKind = "memory";
  private readonly store = new Map<string, EncryptedCacheRecord>();

  async get(key: string): Promise<EncryptedCacheRecord | null> {
    const found = this.store.get(key);
    return found ? cloneRecord(found) : null;
  }

  async put(record: EncryptedCacheRecord): Promise<void> {
    this.store.set(record.key, cloneRecord(record));
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async clear(): Promise<void> {
    this.store.clear();
  }

  async listAll(): Promise<EncryptedCacheRecord[]> {
    return Array.from(this.store.values(), cloneRecord);
  }
}

// 2. IndexedDB Backend ------------------------------------------------------

interface OfflineVaultCacheDBSchema extends DBSchema {
  entries: {
    key: string;
    value: EncryptedCacheRecord;
    indexes: {
      lastAccessedAt: number;
      accessSeq: number;
    };
  };
}

export class IndexedDbCacheBackend implements OfflineCacheBackend {
  readonly kind: CacheBackendKind = "indexeddb";
  private db: IDBPDatabase<OfflineVaultCacheDBSchema> | null = null;

  constructor(
    private readonly dbName: string,
    private readonly factory?: IDBFactory
  ) {}

  async open(): Promise<void> {
    if (this.db) return;

    const previousIdb = globalThis.indexedDB;
    if (this.factory && this.factory !== previousIdb) {
      Object.defineProperty(globalThis, "indexedDB", {
        value: this.factory,
        configurable: true,
        writable: true,
      });
    }

    try {
      this.db = await openDB<OfflineVaultCacheDBSchema>(this.dbName, 1, {
        upgrade(db) {
          const store = db.createObjectStore("entries", { keyPath: "key" });
          store.createIndex("lastAccessedAt", "lastAccessedAt");
          store.createIndex("accessSeq", "accessSeq");
        },
      });
    } finally {
      if (this.factory && this.factory !== previousIdb) {
        Object.defineProperty(globalThis, "indexedDB", {
          value: previousIdb,
          configurable: true,
          writable: true,
        });
      }
    }
  }

  private async ensureDb(): Promise<IDBPDatabase<OfflineVaultCacheDBSchema>> {
    if (!this.db) {
      await this.open();
    }
    if (!this.db) {
      throw new Error("IndexedDB cache backend failed to initialize");
    }
    return this.db;
  }

  async get(key: string): Promise<EncryptedCacheRecord | null> {
    const db = await this.ensureDb();
    const record = await db.get("entries", key);
    if (!record) return null;
    return {
      ...record,
      iv: new Uint8Array(record.iv),
      ciphertext: new Uint8Array(record.ciphertext),
    };
  }

  async put(record: EncryptedCacheRecord): Promise<void> {
    const db = await this.ensureDb();
    await db.put("entries", cloneRecord(record));
  }

  async delete(key: string): Promise<void> {
    const db = await this.ensureDb();
    await db.delete("entries", key);
  }

  async clear(): Promise<void> {
    const db = await this.ensureDb();
    await db.clear("entries");
  }

  async listAll(): Promise<EncryptedCacheRecord[]> {
    const db = await this.ensureDb();
    const records = await db.getAll("entries");
    return records.map((r) => ({
      ...r,
      iv: new Uint8Array(r.iv),
      ciphertext: new Uint8Array(r.ciphertext),
    }));
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

// 3. Origin Private File System (OPFS) Backend ------------------------------

const OPFS_FILE_MAGIC = 0x53564331; // "SVC1" (SpooVault Cache v1)

/**
 * Deterministic, collision-resistant filename encoding for arbitrary cache keys.
 * Uses UTF-8 hex encoding (safe on all filesystems, reversible without collisions).
 */
const encodeOpfsFilename = (key: string): string => {
  const bytes = textEncoder.encode(key);
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `e_${hex}.svc`;
};

const serializeOpfsRecord = (record: EncryptedCacheRecord): Uint8Array => {
  const meta: CacheEntryMeta = {
    key: record.key,
    kind: record.kind,
    contentType: record.contentType,
    plaintextBytes: record.plaintextBytes,
    storedBytes: record.storedBytes,
    createdAt: record.createdAt,
    lastAccessedAt: record.lastAccessedAt,
    accessSeq: record.accessSeq,
    expiresAt: record.expiresAt,
    metadata: record.metadata,
  };
  const headerBytes = textEncoder.encode(JSON.stringify(meta));
  // Binary frame: [4B magic][4B headerLen][4B ivLen][headerBytes][iv][ciphertext]
  const totalLen =
    12 + headerBytes.byteLength + record.iv.byteLength + record.ciphertext.byteLength;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, OPFS_FILE_MAGIC, false);
  view.setUint32(4, headerBytes.byteLength, false);
  view.setUint32(8, record.iv.byteLength, false);

  let offset = 12;
  out.set(headerBytes, offset);
  offset += headerBytes.byteLength;
  out.set(record.iv, offset);
  offset += record.iv.byteLength;
  out.set(record.ciphertext, offset);
  return out;
};

const deserializeOpfsRecord = (buffer: ArrayBuffer): EncryptedCacheRecord | null => {
  if (buffer.byteLength < 12) return null;
  const view = new DataView(buffer);
  if (view.getUint32(0, false) !== OPFS_FILE_MAGIC) return null;

  const headerLen = view.getUint32(4, false);
  const ivLen = view.getUint32(8, false);
  if (12 + headerLen + ivLen > buffer.byteLength) return null;

  const bytes = new Uint8Array(buffer);
  const headerJson = textDecoder.decode(bytes.subarray(12, 12 + headerLen));
  const meta = JSON.parse(headerJson) as CacheEntryMeta;
  const iv = cloneBytes(bytes.subarray(12 + headerLen, 12 + headerLen + ivLen));
  const ciphertext = cloneBytes(bytes.subarray(12 + headerLen + ivLen));

  return {
    ...meta,
    iv,
    ciphertext,
  };
};

export class OpfsCacheBackend implements OfflineCacheBackend {
  readonly kind: CacheBackendKind = "opfs";
  private dirHandle: OpfsDirectoryHandle | null = null;
  private readonly knownFiles = new Set<string>();

  constructor(
    private readonly namespace: string,
    private readonly rootHandle: OpfsDirectoryHandle
  ) {}

  async open(): Promise<void> {
    if (this.dirHandle) return;
    this.dirHandle = await this.rootHandle.getDirectoryHandle(this.namespace, {
      create: true,
    });
  }

  private async ensureDir(): Promise<OpfsDirectoryHandle> {
    if (!this.dirHandle) {
      await this.open();
    }
    if (!this.dirHandle) {
      throw new Error("OPFS directory handle unavailable");
    }
    return this.dirHandle;
  }

  async get(key: string): Promise<EncryptedCacheRecord | null> {
    const dir = await this.ensureDir();
    const filename = encodeOpfsFilename(key);
    try {
      const fileHandle = await dir.getFileHandle(filename, { create: false });
      const file = await fileHandle.getFile();
      const buffer = await file.arrayBuffer();
      return deserializeOpfsRecord(buffer);
    } catch {
      return null;
    }
  }

  async put(record: EncryptedCacheRecord): Promise<void> {
    const dir = await this.ensureDir();
    const filename = encodeOpfsFilename(record.key);
    const fileHandle = await dir.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    const encoded = serializeOpfsRecord(record);
    await writable.write(toArrayBuffer(encoded));
    await writable.close();
    this.knownFiles.add(filename);
  }

  async delete(key: string): Promise<void> {
    const dir = await this.ensureDir();
    const filename = encodeOpfsFilename(key);
    this.knownFiles.delete(filename);
    try {
      await dir.removeEntry(filename);
    } catch {
      // Entry already absent
    }
  }

  async clear(): Promise<void> {
    const dir = await this.ensureDir();
    const names = new Set<string>(this.knownFiles);

    if (typeof dir.values === "function") {
      for await (const handle of dir.values()) {
        if (handle.name && handle.name.endsWith(".svc")) {
          names.add(handle.name);
        }
      }
    }

    for (const filename of names) {
      try {
        await dir.removeEntry(filename);
      } catch {
        // ignore missing files
      }
    }
    this.knownFiles.clear();
  }

  async listAll(): Promise<EncryptedCacheRecord[]> {
    const dir = await this.ensureDir();
    const results: EncryptedCacheRecord[] = [];
    const seen = new Set<string>();

    if (typeof dir.values === "function") {
      for await (const handle of dir.values()) {
        if (handle.kind === "directory") continue;
        const fileHandle = handle as OpfsFileHandle;
        if (fileHandle.name && !fileHandle.name.endsWith(".svc")) continue;
        try {
          const file = await fileHandle.getFile();
          const parsed = deserializeOpfsRecord(await file.arrayBuffer());
          if (parsed) {
            results.push(parsed);
            if (fileHandle.name) {
              seen.add(fileHandle.name);
              this.knownFiles.add(fileHandle.name);
            }
          }
        } catch {
          // Skip corrupted/unreadable files
        }
      }
      return results;
    }

    for (const filename of this.knownFiles) {
      if (seen.has(filename)) continue;
      try {
        const fileHandle = await dir.getFileHandle(filename, { create: false });
        const file = await fileHandle.getFile();
        const parsed = deserializeOpfsRecord(await file.arrayBuffer());
        if (parsed) results.push(parsed);
      } catch {
        // ignore
      }
    }
    return results;
  }
}

// Backend Resolution --------------------------------------------------------

const tryResolveOpfsRoot = async (
  injectedRoot?: OpfsDirectoryHandle
): Promise<OpfsDirectoryHandle | null> => {
  if (injectedRoot) return injectedRoot;
  if (typeof navigator === "undefined") return null;
  const storage = (
    navigator as Navigator & {
      storage?: { getDirectory?: () => Promise<OpfsDirectoryHandle> };
    }
  ).storage;
  if (typeof storage?.getDirectory !== "function") return null;
  try {
    return await storage.getDirectory();
  } catch {
    return null;
  }
};

const tryResolveIdbFactory = (
  injectedFactory?: IDBFactory
): IDBFactory | null => {
  if (injectedFactory) return injectedFactory;
  if (typeof globalThis !== "undefined" && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  return null;
};

const resolveStorageBackend = async (
  config: OfflineVaultCacheConfig
): Promise<OfflineCacheBackend> => {
  const namespace = config.namespace ?? DEFAULT_CACHE_NAMESPACE;
  const pref = config.preferredBackend ?? "auto";

  if (pref === "opfs" || pref === "auto") {
    const root = await tryResolveOpfsRoot(config.opfsRoot);
    if (root) {
      try {
        const backend = new OpfsCacheBackend(namespace, root);
        await backend.open();
        return backend;
      } catch {
        if (pref === "opfs") {
          // Fall through gracefully to memory if OPFS fails at runtime
        }
      }
    }
  }

  if (pref === "indexeddb" || pref === "auto") {
    const factory = tryResolveIdbFactory(config.idbFactory);
    if (factory) {
      try {
        const backend = new IndexedDbCacheBackend(namespace, factory);
        await backend.open();
        return backend;
      } catch {
        // Fall through to memory
      }
    }
  }

  return new MemoryCacheBackend();
};

// ---------------------------------------------------------------------------
// OfflineVaultCacheService
// ---------------------------------------------------------------------------

const vaultPreviewKey = (vaultId: string | number): string =>
  `vault-preview:${String(vaultId)}`;

const documentThumbnailKey = (documentId: string | number): string =>
  `doc-thumb:${String(documentId)}`;

const toUint8Array = async (
  input: Uint8Array | ArrayBuffer | Blob
): Promise<Uint8Array> => {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(await input.arrayBuffer());
};

export class OfflineVaultCacheService {
  private readonly namespace: string;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly defaultTtlMs?: number;
  private readonly now: () => number;
  private readonly config: OfflineVaultCacheConfig;

  private cryptoKey: CryptoKey | null;
  private pendingDerivation: KeyDerivationOptions | null;
  private backend: OfflineCacheBackend | null = null;
  private initPromise: Promise<void> | null = null;

  /** In-memory LRU metadata index hydrated from the active backend. */
  private readonly index = new Map<string, CacheEntryMeta>();
  private totalBytes = 0;
  private seqCounter = 0;

  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(config: OfflineVaultCacheConfig = {}) {
    this.config = config;
    this.namespace = config.namespace ?? DEFAULT_CACHE_NAMESPACE;
    this.maxEntries = config.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES;
    this.defaultTtlMs = config.defaultTtlMs;
    this.now = config.now ?? (() => Date.now());
    this.cryptoKey = config.key ?? null;
    this.pendingDerivation = config.keyDerivation ?? null;
  }

  /**
   * Initialize the storage backend and hydrate the LRU index from persisted
   * encrypted entries. Safe to call multiple times (idempotent).
   */
  async init(): Promise<CacheBackendKind> {
    if (!this.initPromise) {
      this.initPromise = this.initializeInternal();
    }
    await this.initPromise;
    return this.backend!.kind;
  }

  private async initializeInternal(): Promise<void> {
    this.backend = await resolveStorageBackend(this.config);
    const records = await this.backend.listAll();
    this.index.clear();
    this.totalBytes = 0;
    this.seqCounter = 0;

    const currentTime = this.now();
    for (const record of records) {
      if (record.expiresAt !== undefined && record.expiresAt <= currentTime) {
        await this.backend.delete(record.key);
        continue;
      }
      const meta: CacheEntryMeta = {
        key: record.key,
        kind: record.kind,
        contentType: record.contentType,
        plaintextBytes: record.plaintextBytes,
        storedBytes: record.storedBytes,
        createdAt: record.createdAt,
        lastAccessedAt: record.lastAccessedAt,
        accessSeq: record.accessSeq,
        expiresAt: record.expiresAt,
        metadata: record.metadata ? { ...record.metadata } : undefined,
      };
      this.index.set(record.key, meta);
      this.totalBytes += record.storedBytes;
      if (record.accessSeq > this.seqCounter) {
        this.seqCounter = record.accessSeq;
      }
    }

    // Enforce limits if persisted data exceeds current configuration
    await this.evictIfNeeded();
  }

  private async ensureBackend(): Promise<OfflineCacheBackend> {
    await this.init();
    return this.backend!;
  }

  private async ensureKey(): Promise<CryptoKey> {
    if (this.cryptoKey) return this.cryptoKey;
    if (this.pendingDerivation) {
      this.cryptoKey = await deriveSessionCacheKey(this.pendingDerivation);
      this.pendingDerivation = null;
      return this.cryptoKey;
    }
    throw new OfflineCacheLockedError();
  }

  /** Unlock the cache using a pre-derived AES-GCM CryptoKey. */
  unlockWithKey(key: CryptoKey): void {
    this.cryptoKey = key;
    this.pendingDerivation = null;
  }

  /** Derive and install the session AES-GCM CryptoKey from secret material. */
  async unlockWithSecret(options: KeyDerivationOptions): Promise<CryptoKey> {
    const derived = await deriveSessionCacheKey(options);
    this.cryptoKey = derived;
    this.pendingDerivation = null;
    return derived;
  }

  /**
   * Drop the in-memory session key reference so encrypted entries cannot be
   * decrypted while the session is locked. Persisted ciphertexts remain intact.
   */
  lock(): void {
    this.cryptoKey = null;
    this.pendingDerivation = null;
  }

  isLocked(): boolean {
    return this.cryptoKey === null && this.pendingDerivation === null;
  }

  // -------------------------------------------------------------------------
  // Core Encrypted Binary CRUD + Strict LRU
  // -------------------------------------------------------------------------

  /**
   * Encrypt and store a binary payload under `key`, enforcing strict LRU
   * eviction on both `maxEntries` and `maxBytes`.
   */
  async setBytes(
    key: string,
    payload: Uint8Array | ArrayBuffer | Blob,
    options: CachePutOptions = {}
  ): Promise<CacheEntryMeta> {
    if (!key || !key.trim()) {
      throw new Error("Cache key must be a non-empty string");
    }

    const backend = await this.ensureBackend();
    const cryptoKey = await this.ensureKey();

    const kind: CacheEntryKind = options.kind ?? "blob";
    const contentType = options.contentType ?? "application/octet-stream";
    const plaintext = await toUint8Array(payload);
    const aad = buildAad(this.namespace, key, kind);
    const { iv, ciphertext } = await encryptPayload(cryptoKey, plaintext, aad);
    const storedBytes = iv.byteLength + ciphertext.byteLength;

    if (this.maxEntries <= 0 || this.maxBytes <= 0 || storedBytes > this.maxBytes) {
      throw new OfflineCacheQuotaError(storedBytes, this.maxBytes);
    }

    const nowMs = this.now();
    const ttlMs = options.ttlMs ?? this.defaultTtlMs;
    const expiresAt = ttlMs !== undefined ? nowMs + ttlMs : undefined;
    const accessSeq = ++this.seqCounter;

    // Account for replacement of an existing key before evicting
    const existing = this.index.get(key);
    if (existing) {
      this.totalBytes -= existing.storedBytes;
      this.index.delete(key);
    }

    // Evict LRU entries to make room for the new record
    await this.evictIfNeeded(1, storedBytes);

    const record: EncryptedCacheRecord = {
      key,
      kind,
      contentType,
      iv,
      ciphertext,
      plaintextBytes: plaintext.byteLength,
      storedBytes,
      createdAt: nowMs,
      lastAccessedAt: nowMs,
      accessSeq,
      expiresAt,
      metadata: options.metadata ? { ...options.metadata } : undefined,
    };

    await backend.put(record);

    const meta: CacheEntryMeta = {
      key: record.key,
      kind: record.kind,
      contentType: record.contentType,
      plaintextBytes: record.plaintextBytes,
      storedBytes: record.storedBytes,
      createdAt: record.createdAt,
      lastAccessedAt: record.lastAccessedAt,
      accessSeq: record.accessSeq,
      expiresAt: record.expiresAt,
      metadata: record.metadata ? { ...record.metadata } : undefined,
    };

    this.index.set(key, meta);
    this.totalBytes += storedBytes;
    return meta;
  }

  /**
   * Retrieve and decrypt a cached binary payload.
   * - Returns `null` on cache miss or TTL expiry.
   * - Throws `OfflineCacheDecryptionError` if the key is wrong or data is tampered.
   * - Promotes the accessed entry to Most Recently Used (MRU).
   */
  async getBytes(key: string): Promise<CachedBinaryEntry | null> {
    const backend = await this.ensureBackend();
    const cryptoKey = await this.ensureKey();

    const record = await backend.get(key);
    if (!record) {
      this.misses += 1;
      return null;
    }

    const nowMs = this.now();
    if (record.expiresAt !== undefined && record.expiresAt <= nowMs) {
      await this.delete(key);
      this.misses += 1;
      return null;
    }

    const aad = buildAad(this.namespace, record.key, record.kind);
    const plaintext = await decryptPayload(
      cryptoKey,
      record.key,
      record.iv,
      record.ciphertext,
      aad
    );

    // Promote to MRU
    const newSeq = ++this.seqCounter;
    record.lastAccessedAt = nowMs;
    record.accessSeq = newSeq;
    await backend.put(record);

    const meta: CacheEntryMeta = {
      key: record.key,
      kind: record.kind,
      contentType: record.contentType,
      plaintextBytes: record.plaintextBytes,
      storedBytes: record.storedBytes,
      createdAt: record.createdAt,
      lastAccessedAt: record.lastAccessedAt,
      accessSeq: record.accessSeq,
      expiresAt: record.expiresAt,
      metadata: record.metadata ? { ...record.metadata } : undefined,
    };
    this.index.set(key, meta);
    this.hits += 1;

    return {
      data: plaintext,
      contentType: record.contentType,
      meta,
    };
  }

  /** Encrypt and store a JSON-serializable object under `key`. */
  async setJson<T>(
    key: string,
    value: T,
    options: CachePutOptions = {}
  ): Promise<CacheEntryMeta> {
    const encoded = textEncoder.encode(JSON.stringify(value));
    return this.setBytes(key, encoded, {
      ...options,
      contentType: options.contentType ?? "application/json",
    });
  }

  /** Retrieve and decrypt a JSON-serialized entry. */
  async getJson<T>(key: string): Promise<CachedJsonEntry<T> | null> {
    const entry = await this.getBytes(key);
    if (!entry) return null;
    const decoded = JSON.parse(textDecoder.decode(entry.data)) as T;
    return {
      data: decoded,
      meta: entry.meta,
    };
  }

  /** Delete a single cached entry. */
  async delete(key: string): Promise<boolean> {
    const backend = await this.ensureBackend();
    const existing = this.index.get(key);
    if (existing) {
      this.totalBytes -= existing.storedBytes;
      this.index.delete(key);
    }
    await backend.delete(key);
    return existing !== undefined;
  }

  /** Check whether a non-expired entry exists in the cache (does not affect LRU order). */
  async has(key: string): Promise<boolean> {
    await this.ensureBackend();
    const meta = this.index.get(key);
    if (!meta) return false;
    if (meta.expiresAt !== undefined && meta.expiresAt <= this.now()) {
      await this.delete(key);
      return false;
    }
    return true;
  }

  /** Return all currently cached keys ordered from Least Recently Used to Most Recently Used. */
  async keys(): Promise<string[]> {
    await this.ensureBackend();
    return Array.from(this.index.values())
      .sort((a, b) => a.accessSeq - b.accessSeq)
      .map((m) => m.key);
  }

  /** Clear all encrypted entries from the active backend. */
  async clear(): Promise<void> {
    const backend = await this.ensureBackend();
    await backend.clear();
    this.index.clear();
    this.totalBytes = 0;
  }

  /** Read raw encrypted record directly from backend (useful for inspection/auditing). */
  async getRawRecord(key: string): Promise<EncryptedCacheRecord | null> {
    const backend = await this.ensureBackend();
    return backend.get(key);
  }

  /** Return current cache utilization, backend type, and hit/miss/eviction counters. */
  async getStats(): Promise<OfflineCacheStats> {
    const backend = await this.ensureBackend();
    return {
      backend: backend.kind,
      entryCount: this.index.size,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      locked: this.isLocked(),
    };
  }

  /** Close underlying storage resources (e.g. IndexedDB connection). */
  async close(): Promise<void> {
    if (this.backend?.close) {
      await this.backend.close();
    }
  }

  // -------------------------------------------------------------------------
  // High-Level Vault Preview & Document Thumbnail Helpers
  // -------------------------------------------------------------------------

  async cacheVaultPreview(
    vaultId: string | number,
    preview: VaultPreviewPayload,
    options: Omit<CachePutOptions, "kind"> = {}
  ): Promise<CacheEntryMeta> {
    return this.setJson(vaultPreviewKey(vaultId), preview, {
      ...options,
      kind: "vault-preview",
      contentType: "application/json",
    });
  }

  async getVaultPreview<T extends VaultPreviewPayload = VaultPreviewPayload>(
    vaultId: string | number
  ): Promise<T | null> {
    const entry = await this.getJson<T>(vaultPreviewKey(vaultId));
    return entry ? entry.data : null;
  }

  async cacheDocumentThumbnail(
    documentId: string | number,
    thumbnail: Uint8Array | ArrayBuffer | Blob,
    contentType = "image/webp",
    options: Omit<CachePutOptions, "kind" | "contentType"> = {}
  ): Promise<CacheEntryMeta> {
    return this.setBytes(documentThumbnailKey(documentId), thumbnail, {
      ...options,
      kind: "document-thumbnail",
      contentType,
    });
  }

  async getDocumentThumbnail(
    documentId: string | number
  ): Promise<CachedBinaryEntry | null> {
    return this.getBytes(documentThumbnailKey(documentId));
  }

  /**
   * Retrieve a JSON resource with instant zero-latency offline cache support.
   *
   * - `"cache-first"` (default): serves the decrypted local entry immediately
   *   without touching the network; populates the cache on miss.
   * - `"network-first"`: fetches live when online and refreshes the encrypted
   *   cache; transparently falls back to the decrypted cache when offline or
   *   on network errors.
   */
  async getOrFetchJson<T>(
    key: string,
    fetcher: () => Promise<T>,
    options: GetOrFetchOptions = {}
  ): Promise<OfflineFetchResult<T>> {
    const strategy = options.strategy ?? "cache-first";

    if (strategy === "cache-first") {
      const cached = await this.getJson<T>(key);
      if (cached) {
        return { data: cached.data, source: "cache" };
      }
      if (!isBrowserOnline()) {
        throw new Error(`Offline and no cached entry found for "${key}"`);
      }
      const live = await fetcher();
      await this.setJson(key, live, options.putOptions);
      return { data: live, source: "network" };
    }

    // network-first
    if (!isBrowserOnline()) {
      const cached = await this.getJson<T>(key);
      if (cached) {
        return { data: cached.data, source: "cache" };
      }
      throw new Error(`Offline and no cached entry found for "${key}"`);
    }

    try {
      const live = await fetcher();
      try {
        await this.setJson(key, live, options.putOptions);
      } catch {
        // Cache write errors must not break live reads
      }
      return { data: live, source: "network" };
    } catch (error) {
      if (!isConnectivityError(error)) {
        throw error;
      }
      const cached = await this.getJson<T>(key);
      if (cached) {
        return { data: cached.data, source: "cache" };
      }
      throw error;
    }
  }

  /**
   * Retrieve a binary resource (e.g. document thumbnail) with instant
   * zero-latency offline cache support.
   */
  async getOrFetchBytes(
    key: string,
    fetcher: () => Promise<{ data: Uint8Array | ArrayBuffer | Blob; contentType?: string }>,
    options: GetOrFetchOptions = {}
  ): Promise<OfflineFetchResult<CachedBinaryEntry>> {
    const strategy = options.strategy ?? "cache-first";

    if (strategy === "cache-first") {
      const cached = await this.getBytes(key);
      if (cached) {
        return { data: cached, source: "cache" };
      }
      if (!isBrowserOnline()) {
        throw new Error(`Offline and no cached binary entry found for "${key}"`);
      }
      const live = await fetcher();
      const bytes = await toUint8Array(live.data);
      const contentType =
        live.contentType ??
        options.putOptions?.contentType ??
        "application/octet-stream";
      const meta = await this.setBytes(key, bytes, {
        ...options.putOptions,
        contentType,
      });
      return {
        data: { data: bytes, contentType, meta },
        source: "network",
      };
    }

    if (!isBrowserOnline()) {
      const cached = await this.getBytes(key);
      if (cached) {
        return { data: cached, source: "cache" };
      }
      throw new Error(`Offline and no cached binary entry found for "${key}"`);
    }

    try {
      const live = await fetcher();
      const bytes = await toUint8Array(live.data);
      const contentType =
        live.contentType ??
        options.putOptions?.contentType ??
        "application/octet-stream";
      const meta = await this.setBytes(key, bytes, {
        ...options.putOptions,
        contentType,
      });
      return {
        data: { data: bytes, contentType, meta },
        source: "network",
      };
    } catch (error) {
      if (!isConnectivityError(error)) {
        throw error;
      }
      const cached = await this.getBytes(key);
      if (cached) {
        return { data: cached, source: "cache" };
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Internal Strict LRU Eviction
  // -------------------------------------------------------------------------

  private async evictIfNeeded(
    incomingEntries = 0,
    incomingBytes = 0
  ): Promise<void> {
    if (
      this.index.size + incomingEntries <= this.maxEntries &&
      this.totalBytes + incomingBytes <= this.maxBytes
    ) {
      return;
    }

    const backend = this.backend!;
    // Sort strictly by ascending accessSeq (lowest = least recently used)
    const candidates = Array.from(this.index.values()).sort(
      (a, b) => a.accessSeq - b.accessSeq
    );

    for (const victim of candidates) {
      if (
        this.index.size + incomingEntries <= this.maxEntries &&
        this.totalBytes + incomingBytes <= this.maxBytes
      ) {
        break;
      }
      this.index.delete(victim.key);
      this.totalBytes -= victim.storedBytes;
      await backend.delete(victim.key);
      this.evictions += 1;
    }
  }
}

// ---------------------------------------------------------------------------
// Default Shared Singleton
// ---------------------------------------------------------------------------

export const offlineVaultCacheService = new OfflineVaultCacheService();
