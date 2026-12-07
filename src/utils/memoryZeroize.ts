/**
 * Ephemeral memory zeroization helpers for decrypted document payloads.
 *
 * Ensures plaintext Uint8Array / ArrayBuffer views are explicitly overwritten
 * with zeros via `.fill(0)` as soon as a Blob is constructed, downloaded, or
 * rendered, reducing plaintext residency in heap memory.
 */

export type ZeroizableBuffer = Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined;

/**
 * Overwrites every byte of the supplied buffer or typed-array view with 0.
 * Safe to call with null, undefined, or detached/empty buffers.
 */
export function zeroizeBuffer(buffer: ZeroizableBuffer): void {
  if (!buffer) return;
  if (ArrayBuffer.isView(buffer)) {
    if (buffer.byteLength === 0) return;
    if (
      buffer instanceof Uint8Array ||
      (Object.prototype.toString.call(buffer) === "[object Uint8Array]" &&
        typeof (buffer as Uint8Array).fill === "function")
    ) {
      (buffer as Uint8Array).fill(0);
      return;
    }
    new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).fill(0);
    return;
  }
  if (buffer instanceof ArrayBuffer) {
    if (buffer.byteLength > 0) {
      new Uint8Array(buffer).fill(0);
    }
  }
}

/**
 * Overwrites all provided buffers with zeros.
 */
export function zeroizeBuffers(buffers: ZeroizableBuffer[]): void {
  for (const buf of buffers) {
    zeroizeBuffer(buf);
  }
}

/**
 * Runs `fn` with a decrypted `Uint8Array` and guarantees the buffer is
 * zero-wiped via `.fill(0)` in `finally` — whether `fn` succeeds or throws.
 */
export async function withEphemeralBuffer<T>(
  bytes: Uint8Array,
  fn: (bytes: Uint8Array) => Promise<T> | T
): Promise<T> {
  try {
    return await fn(bytes);
  } finally {
    zeroizeBuffer(bytes);
  }
}

/**
 * Creates a Blob and temporary object URL from `bytes`, then immediately
 * zero-wipes both the caller's `bytes` buffer and any intermediate copy.
 */
export function createZeroizedBlobUrl(
  bytes: Uint8Array,
  mimeType: string
): { blob: Blob; url: string } {
  const copy = new Uint8Array(bytes.byteLength);
  try {
    copy.set(bytes);
    const blob = new Blob([copy.buffer as ArrayBuffer], { type: mimeType });
    const url = URL.createObjectURL(blob);
    return { blob, url };
  } finally {
    zeroizeBuffers([bytes, copy]);
  }
}
