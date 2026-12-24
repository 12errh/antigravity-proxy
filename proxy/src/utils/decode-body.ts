import zlib from 'zlib';

const MAX_BODY_BYTES = 256 * 1024 * 1024; // cap decompressed size (zip bombs)

/** Undo a request's content-encoding; Antigravity gzips its model requests. */
export function decodeBody(body: Buffer, encoding?: string | string[]): Buffer {
  const opts = { maxOutputLength: MAX_BODY_BYTES };
  const encodings = String(encoding ?? '').toLowerCase().split(',').map(e => e.trim()).filter(Boolean);
  for (const enc of encodings.reverse()) {
    if (enc === 'gzip' || enc === 'x-gzip') body = zlib.gunzipSync(body, opts);
    else if (enc === 'br') body = zlib.brotliDecompressSync(body, opts);
    else if (enc === 'deflate') body = zlib.inflateSync(body, opts);
    else if (enc === 'zstd') body = zlib.zstdDecompressSync(body, opts);
    else if (enc !== 'identity') throw new Error(`Unsupported content-encoding: ${enc}`);
  }
  return body;
}
