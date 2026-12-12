import assert from 'node:assert/strict';
import test from 'node:test';
import wrtc from '@roamhq/wrtc';
import { moduleUrl } from './load-ts.mjs';

const { DirectPeer, validFile, validateSendFile, MAX_FILE_BYTES, MAX_TEXT_BYTES, CHUNK_BYTES } = await import(
  await moduleUrl('src/transfer.ts')
);
const { fileBadge, isPreviewImage, isPreviewText, makeTextSnippet } = await import(await moduleUrl('src/preview.ts'));
const { deriveRoomKey, isValidRoomId, normalizeRoomId, randomRoomId } = await import(await moduleUrl('src/room.ts'));

const peers = [];
const connections = [];

const make = () => {
  const peer = new DirectPeer({ id: crypto.randomUUID(), label: 'Test Peer' });
  peers.push(peer);
  return peer;
};

async function until(predicate, milliseconds = 10000) {
  const deadline = Date.now() + milliseconds;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for RTC peer');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function connect() {
  const a = make();
  const b = make();
  const pcA = new wrtc.RTCPeerConnection({ iceServers: [] });
  const pcB = new wrtc.RTCPeerConnection({ iceServers: [] });
  connections.push(pcA, pcB);
  const session = crypto.randomUUID();
  pcA.onicecandidate = event => {
    if (event.candidate) void pcB.addIceCandidate(event.candidate);
  };
  pcB.onicecandidate = event => {
    if (event.candidate) void pcA.addIceCandidate(event.candidate);
  };
  pcB.ondatachannel = event => b.attach(event.channel, 0, session);
  a.attach(pcA.createDataChannel('aegis-drop-v4', { ordered: true }), 0, session);
  await pcA.setLocalDescription(await pcA.createOffer());
  await pcB.setRemoteDescription(pcA.localDescription);
  await pcB.setLocalDescription(await pcB.createAnswer());
  await pcA.setRemoteDescription(pcB.localDescription);
  await until(() => a.getSnapshot().status === 'connected' && b.getSnapshot().status === 'connected');
  return { a, b };
}

test('two native WebRTC peers exchange text and stream files without storage', async t => {
  try {
    const { a, b } = await connect();

    await t.test('bidirectional Unicode text', async () => {
      const receivedA = [];
      const receivedB = [];
      a.onText = event => receivedA.push(event.text);
      b.onText = event => receivedB.push(event.text);

      a.sendText('  Xin chào 🌿\n漢字  ');
      b.sendText('reply from B');
      await until(() => receivedA.length === 1 && receivedB.length === 1);
      assert.equal(receivedB[0], '  Xin chào 🌿\n漢字  ');
      assert.equal(receivedA[0], 'reply from B');
    });

    for (const size of [0, 37, CHUNK_BYTES, CHUNK_BYTES + 1, 512 * 1024 + 7]) {
      await t.test(`binary file ${size} bytes transfers identically`, async () => {
        const bytes = new Uint8Array(size);
        for (let i = 0; i < size; i++) bytes[i] = (i * 17 + 3) & 255;

        let got = null;
        b.onFile = event => {
          got = event;
        };

        await a.sendFile(new File([bytes], `file-${size}.bin`, { type: 'application/octet-stream' }));
        await until(() => got !== null);
        assert.equal(got.name, `file-${size}.bin`);
        assert.equal(got.size, size);
        assert.deepEqual(new Uint8Array(await got.blob.arrayBuffer()), bytes);
        assert.equal(a.getSnapshot().sending, null);
        assert.equal(b.getSnapshot().receiving, null);
      });
    }

    await t.test('simultaneous bidirectional file transfer', async () => {
      let gotA = null;
      let gotB = null;
      a.onFile = event => {
        gotA = event;
      };
      b.onFile = event => {
        gotB = event;
      };

      await Promise.all([a.sendFile(new File(['from A'], 'a.bin')), b.sendFile(new File(['from B'], 'b.bin'))]);
      await until(() => gotA !== null && gotB !== null);
      assert.equal(await gotB.blob.text(), 'from A');
      assert.equal(await gotA.blob.text(), 'from B');
    });
  } finally {
    peers.splice(0).forEach(peer => peer.disconnect());
    connections.splice(0).forEach(pc => pc.close());
  }
});

test('validation rejects malformed inputs and oversized payloads', () => {
  assert.throws(() => validFile('../bad.txt', 'text/plain', 10));
  assert.throws(() => validFile('ok.txt', 'bad\nmime', 10));
  assert.throws(() => validFile('huge.bin', 'application/octet-stream', MAX_FILE_BYTES + 1));
  assert.throws(() => validateSendFile({ name: 'big.bin', type: 'application/octet-stream', size: MAX_FILE_BYTES + 1 }));

  const peer = new DirectPeer();
  assert.throws(() => peer.sendText('x'.repeat(MAX_TEXT_BYTES + 1)));
});

test('preview helpers classify files and extract bounded text snippets', async () => {
  assert.equal(fileBadge('application/pdf', 'report.pdf'), 'PDF');
  assert.equal(fileBadge('application/zip', 'archive.zip'), 'ZIP');
  assert.equal(isPreviewImage('image/png', 'photo.png'), true);
  assert.equal(isPreviewText('text/plain', 'notes.txt'), true);
  assert.equal(isPreviewText('application/octet-stream', 'app.ts'), true);

  const code = Array.from({ length: 12 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
  const snippet = await makeTextSnippet(new Blob([code], { type: 'text/plain' }), 'text/plain', 'sample.ts');
  assert.ok(snippet?.startsWith('const line1 = 1;'));
  assert.ok(snippet?.endsWith('\n…'));
  assert.equal(snippet?.split('\n').length, 9); // 8 lines + ellipsis

  const binary = new Blob([new Uint8Array([0, 1, 2, 3])], { type: 'text/plain' });
  assert.equal(await makeTextSnippet(binary, 'text/plain', 'fake.txt'), undefined);
});

test('room ID validation and PIN key derivation are deterministic and isolated', async () => {
  assert.equal(normalizeRoomId('  Nha-Tui!@# 12 '), 'nha-tui12');
  assert.equal(isValidRoomId('nha-tui12'), true);
  assert.equal(isValidRoomId('ab'), false);
  assert.equal(isValidRoomId('-bad'), false);
  assert.match(randomRoomId('tmp-'), /^tmp-[a-z0-9]{6}$/);

  const key1 = await deriveRoomKey('nha-tui', '1234');
  const key2 = await deriveRoomKey('nha-tui', ' 1234 ');
  const keyOtherPin = await deriveRoomKey('nha-tui', '9999');
  const keyOtherRoom = await deriveRoomKey('other-room', '1234');
  const keyEmpty = await deriveRoomKey('nha-tui', '   ');

  assert.equal(key1.length, 64);
  assert.equal(key1, key2);
  assert.notEqual(key1, keyOtherPin);
  assert.notEqual(key1, keyOtherRoom);
  assert.equal(keyEmpty, '');
});
