import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { decodeBody } from '../src/utils/decode-body.js';

test('decodeBody undoes each content-encoding and rejects unknown ones', () => {
  const raw = Buffer.from('{"model":"x"}');
  assert.deepEqual(decodeBody(raw), raw);
  assert.deepEqual(decodeBody(zlib.gzipSync(raw), 'gzip'), raw);
  assert.deepEqual(decodeBody(zlib.brotliCompressSync(raw), 'br'), raw);
  assert.deepEqual(decodeBody(zlib.deflateSync(raw), 'deflate'), raw);
  assert.deepEqual(decodeBody(zlib.zstdCompressSync(raw), 'zstd'), raw);
  assert.deepEqual(decodeBody(zlib.brotliCompressSync(zlib.gzipSync(raw)), 'gzip, br'), raw);
  assert.throws(() => decodeBody(raw, 'nope'));
  assert.throws(() => decodeBody(raw, 'gzip'));
});
