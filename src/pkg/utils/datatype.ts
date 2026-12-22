/* ---------- Helper functions ---------- */

/** Convert a Blob/File to Uint8Array */
export const blobToUint8Array = async (blob: Blob): Promise<Uint8Array<ArrayBuffer>> => {
  if (typeof blob?.arrayBuffer === "function") return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = function () {
      resolve(new Uint8Array(reader.result as ArrayBuffer));
    };
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  });
};

/** Base64 -> Uint8Array (browser-safe) */
export function base64ToUint8(b64: string): Uint8Array<ArrayBuffer> {
  if (typeof (Uint8Array as any).fromBase64 === "function") {
    // JS 2025
    return (Uint8Array as any).fromBase64(b64) as Uint8Array<ArrayBuffer>;
  } else if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
    // Node.js
    return Uint8Array.from(Buffer.from(b64, "base64"));
  } else {
    // Fallback
    const bin = atob(b64);
    const ab = new ArrayBuffer(bin.length);
    const out = new Uint8Array<ArrayBuffer>(ab); // <- Uint8Array<ArrayBuffer>
    for (let i = 0, l = bin.length; i < l; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
}

export function uint8ToBase64(uint8arr: Uint8Array<ArrayBufferLike>): string {
  if (typeof (uint8arr as any).toBase64 === "function") {
    // JS 2025
    return (uint8arr as any).toBase64() as string;
  } else if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
    // Node.js
    return Buffer.from(uint8arr).toString("base64") as string;
  } else {
    // 旧版 Chromium 的扩展 Service Worker 栈约 500 KB，一次最多展开约 6.2 万个参数（每个 8 字节），超出会抛 RangeError。
    // 每次只展开 3072 个（约 24 KB），给调用方留足栈空间。
    const chunkSize = 3072;
    // 失效视图的 length 为 0，直接展开会抛 TypeError；若走下面的归一化，越界视图会被静默编码成空数据。
    if (uint8arr.length <= chunkSize) return btoa(String.fromCharCode(...uint8arr));
    // subarray 会调用子类构造函数，忽略偏移参数的子类会让每块都拿到整个缓冲区，因此先归一化为原生视图。
    uint8arr = new Uint8Array(uint8arr.buffer, uint8arr.byteOffset, uint8arr.byteLength);
    let binary = "";
    for (let i = 0; i < uint8arr.length; i += chunkSize) {
      binary += String.fromCharCode(...uint8arr.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
}

// Split Uint8Array (or ArrayBuffer) into 2MB chunks as Uint8Array views
export function chunkUint8(src: Uint8Array | ArrayBuffer, chunkSize = 2 * 1024 * 1024): Uint8Array<ArrayBufferLike>[] {
  if (chunkSize <= 0) throw new RangeError("chunkSize must be > 0");
  // Fast path: normalize to a Uint8Array view without copying
  const u8 = src instanceof Uint8Array ? src : new Uint8Array(src);
  const len = u8.length;
  if (len < chunkSize) return len ? [u8.subarray(0)] : [];
  const full = Math.floor(len / chunkSize);
  const rem = len - full * chunkSize;
  const outLen = rem ? full + 1 : full;
  const chunks = new Array<Uint8Array>(outLen);
  let offset = 0;
  for (let k = 0; k < full; k++) chunks[k] = u8.subarray(offset, (offset += chunkSize));
  if (rem) chunks[full] = u8.subarray(offset);
  return chunks; // array of Uint8Array views
}

// Helper to join Uint8Array chunks
export function concatUint8(chunks: readonly Uint8Array<ArrayBufferLike>[]): Uint8Array<ArrayBuffer> {
  const n = chunks.length;
  if (n === 0) return new Uint8Array(0);
  if (n === 1) {
    return new Uint8Array(chunks[0]);
  }
  let total = 0;
  for (let i = 0; i < n; i++) total += chunks[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < n; i++) {
    const chunk = chunks[i];
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
