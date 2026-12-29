import test from 'node:test';
import assert from 'node:assert/strict';
import { videoDownloadFile } from '../player-inspector/lib/output.js';

test('disk staging snapshots receive the final MP4 filename and MIME type without changing bytes', async () => {
  const bytes = Uint8Array.from([
    0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0,
  ]);
  const source = new File([bytes], 'asset-example.part', {
    type: 'text/plain',
    lastModified: 123,
  });
  // The wrapper must not call methods that materialize the complete source.
  source.arrayBuffer = () =>
    assert.fail('Do not load the complete staged video');
  source.text = () => assert.fail('Do not convert the video to text');
  const result = videoDownloadFile(source, 'sample_file.mp4');
  assert.equal(result.name, 'sample_file.mp4');
  assert.equal(result.type, 'video/mp4');
  assert.equal(result.size, bytes.length);
  assert.equal(result.lastModified, 123);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});

test('TS exports receive video/mp2t and unsupported filename extensions are rejected', () => {
  const source = new Blob([Uint8Array.of(0x47)]);
  assert.equal(videoDownloadFile(source, 'video.ts').type, 'video/mp2t');
  assert.throws(() => videoDownloadFile(source, 'video.txt'), /\.mp4 or \.ts/);
});
