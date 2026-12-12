import assert from 'node:assert/strict';
import test from 'node:test';
import wrtc from '@roamhq/wrtc';
import { moduleUrl } from './load-ts.mjs';

const { DirectPeer, validFile, validateSendFile, MAX_FILE_BYTES, MAX_TEXT_BYTES, CHUNK_BYTES } = await import(
  await moduleUrl('src/transfer.ts')
);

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
