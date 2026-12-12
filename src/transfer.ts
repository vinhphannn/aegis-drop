export const CHUNK_BYTES = 16 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const MAX_TEXT_BYTES = 64 * 1024; // 64 KiB
const MAX_CONTROL_BYTES = 80 * 1024;
const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;
const encoder = new TextEncoder();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function check(ok: unknown, message = 'Invalid peer message.'): asserts ok {
  if (!ok) throw new Error(message);
}

export interface TransferProgress {
  id: string;
  name: string;
  size: number;
  direction: 'send' | 'receive';
  phase: 'sending' | 'receiving' | 'verifying' | 'done' | 'failed';
  bytes: number;
  error?: string;
}

export interface PeerSnapshot {
  status: 'disconnected' | 'connecting' | 'connected' | 'failed';
  error: string | null;
  device?: { id: string; label: string };
  sending: TransferProgress | null;
  receiving: TransferProgress | null;
}

export interface ReceivedFileEvent {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  blob: Blob;
}

interface IncomingFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  received: number;
  chunks: Uint8Array[];
}

export function validFile(name: unknown, mime: unknown, size: unknown) {
  check(
    typeof name === 'string' &&
      name.length > 0 &&
      encoder.encode(name).length <= 4096 &&
      !/[\x00-\x1f\x7f/\\]/.test(name),
    'Invalid filename.',
  );
  check(typeof mime === 'string' && mime.length <= 255 && /^[\x20-\x7e]+$/.test(mime), 'Invalid file type.');
  check(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 && size <= MAX_FILE_BYTES, 'File too large (max 2 GiB).');
}

export function validateSendFile(file: File) {
  validFile(file.name || 'screenshot.png', file.type || 'application/octet-stream', file.size);
}

export class DirectPeer {
  private state: PeerSnapshot = { status: 'disconnected', error: null, sending: null, receiving: null };
  private listeners = new Set<() => void>();
  private connection?: import('peerjs').DataConnection;
  private channel?: RTCDataChannel;
  private session = '';
  private epoch = 0;
  private hello = false;
  private incoming?: IncomingFile;
  private finishing = false;
  private receiveTimer?: ReturnType<typeof setTimeout>;
  private lastProgressAt = 0;
  private ack?: { id: string; resolve: () => void; reject: (error: Error) => void };

  onText?: (event: { id: string; text: string }) => void;
  onFile?: (event: ReceivedFileEvent) => void;
  onPeers?: (peers: string[]) => void;
  onBye?: () => void;
  lastSeen = Date.now();

  constructor(private readonly localDevice?: { id: string; label: string }) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.state;

  private update(patch: Partial<PeerSnapshot>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(fn => fn());
  }

  private armReceiveTimeout() {
    clearTimeout(this.receiveTimer);
    this.receiveTimer = setTimeout(() => this.fail(new Error('Transfer timed out.')), 30000);
  }

  disconnect = () => {
    clearTimeout(this.receiveTimer);
    this.epoch++;
    this.ack?.reject(new Error('Connection closed.'));
    this.ack = undefined;
    this.connection?.close();
    this.connection = undefined;
    this.channel?.close();
    this.channel = undefined;
    this.hello = false;
    if (this.incoming) {
      for (const chunk of this.incoming.chunks) chunk.fill(0);
      this.incoming.chunks.length = 0;
    }
    this.incoming = undefined;
    this.finishing = false;
    this.update({ status: 'disconnected', error: null, sending: null, receiving: null });
  };

  private fail(error: unknown) {
    const message = error instanceof Error ? error.message : 'Transfer failed.';
    if (this.incoming && this.channel?.readyState === 'open') {
      try {
        this.control({ type: 'file-error', id: this.incoming.id, reason: message });
      } catch {
        // Ignore if channel already closing
      }
    }
    this.disconnect();
    this.update({ status: 'failed', error: message });
  }

  sendPeers(peers: string[]) {
    this.ready();
    this.control({ type: 'peers', peers });
  }

  sendPing() {
    if (this.hello && this.channel?.readyState === 'open') {
      try {
        this.control({ type: 'ping' });
      } catch {
        // Ignore if closing
      }
    }
  }

  sendBye() {
    if (this.channel?.readyState === 'open') {
      try {
        this.control({ type: 'bye' });
      } catch {
        // Ignore
      }
    }
  }

  getDataChannelState(): RTCDataChannelState | undefined {
    return this.channel?.readyState;
  }

  connect(connection: import('peerjs').DataConnection, session: string) {
    if (this.channel) {
      connection.close();
      return;
    }
    this.connection = connection;
    this.session = session;
    this.update({ status: 'connecting', error: null });
    this.attach(connection.dataChannel, this.epoch);
  }

  attach(channel: RTCDataChannel, epoch = this.epoch, session?: string) {
    if (session) this.session = session;
    if (this.channel && this.channel !== channel) {
      channel.close();
      return;
    }
    check(channel.ordered, 'DataChannel must be ordered.');
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER;

    const opened = () => {
      if (epoch === this.epoch) {
        this.control({ type: 'hello', device: this.localDevice, protocol: 4 });
      }
    };
    channel.addEventListener('open', opened);
    channel.addEventListener('close', () => {
      if (epoch === this.epoch) this.disconnect();
    });
    channel.addEventListener('error', () => {
      if (epoch === this.epoch) {
        if (this.state.sending || this.incoming) this.fail(new Error('Data transfer failed.'));
        else this.disconnect();
      }
    });
    channel.addEventListener('message', event => {
      if (epoch === this.epoch) {
        try {
          this.receive(event.data, epoch);
        } catch (error) {
          this.fail(error);
        }
      }
    });
    if (channel.readyState === 'open') opened();
  }

  private control(value: Record<string, unknown>) {
    check(this.channel?.readyState === 'open', 'Not connected to any device.');
    const encoded = JSON.stringify({ ...value, v: 1, session: this.session });
    check(encoder.encode(encoded).length <= MAX_CONTROL_BYTES, 'Message is too large.');
    this.sendRaw(encoded);
  }

  private sendRaw(data: string | ArrayBuffer) {
    if (this.connection) this.connection.send(data);
    else this.channel!.send(data as string);
  }

  private ready() {
    check(this.hello && this.channel?.readyState === 'open' && this.state.status === 'connected', 'Not connected to any device.');
  }

  private receive(data: unknown, epoch: number) {
    this.lastSeen = Date.now();
    if (typeof data !== 'string') {
      check(
        this.hello &&
          this.incoming &&
          !this.finishing &&
          data instanceof ArrayBuffer &&
          data.byteLength > 0 &&
          data.byteLength <= CHUNK_BYTES,
        'Unexpected file chunk.',
      );
      check(data.byteLength === Math.min(CHUNK_BYTES, this.incoming.size - this.incoming.received), 'Wrong file chunk size.');
      check(this.incoming.received + data.byteLength <= this.incoming.size, 'Wrong file byte count.');

      this.incoming.chunks.push(new Uint8Array(data));
      this.incoming.received += data.byteLength;
      this.armReceiveTimeout();

      const now = performance.now();
      if (this.incoming.received === this.incoming.size || now - this.lastProgressAt >= 60) {
        this.lastProgressAt = now;
        this.update({
          receiving: {
            id: this.incoming.id,
            name: this.incoming.name,
            size: this.incoming.size,
            direction: 'receive',
            phase: 'receiving',
            bytes: this.incoming.received,
          },
        });
      }
      return;
    }

    check(data.length <= MAX_CONTROL_BYTES && encoder.encode(data).length <= MAX_CONTROL_BYTES);
    const value = JSON.parse(data);
    check(value && value.v === 1 && value.session === this.session);

    if (value.type === 'hello') {
      check(value.protocol === 4, 'Other device uses an incompatible version. Reload both pages.');
      if (value.device) {
        check(
          typeof value.device.id === 'string' &&
            uuid.test(value.device.id) &&
            typeof value.device.label === 'string' &&
            value.device.label.length <= 80,
        );
      }
      this.hello = true;
      this.lastSeen = Date.now();
      this.update({ status: 'connected', error: null, device: value.device });
      return;
    }

    check(this.hello);

    if (value.type === 'ping') {
      this.control({ type: 'pong' });
      return;
    }

    if (value.type === 'pong') {
      return;
    }

    if (value.type === 'bye') {
      this.onBye?.();
      this.disconnect();
      return;
    }

    if (value.type === 'peers') {
      check(Array.isArray(value.peers) && value.peers.length <= 64 && value.peers.every((id: unknown) => typeof id === 'string' && id.length <= 128));
      this.onPeers?.(value.peers);
      return;
    }

    if (value.type === 'text') {
      check(typeof value.id === 'string' && uuid.test(value.id) && typeof value.text === 'string' && encoder.encode(value.text).length <= MAX_TEXT_BYTES);
      this.onText?.({ id: value.id, text: value.text });
      return;
    }

    if (value.type === 'file-start') {
      check(!this.incoming && !this.finishing, 'Another file is receiving.');
      check(typeof value.id === 'string' && uuid.test(value.id), 'Malformed file ID.');
      validFile(value.name, value.mime, value.size);
      this.incoming = { id: value.id, name: value.name, mime: value.mime, size: value.size, received: 0, chunks: [] };
      this.update({
        receiving: { id: value.id, name: value.name, size: value.size, direction: 'receive', phase: 'receiving', bytes: 0 },
      });
      this.armReceiveTimeout();
      return;
    }

    if (value.type === 'file-end') {
      const incoming = this.incoming;
      check(incoming && !this.finishing && value.id === incoming.id, 'Unexpected file completion.');
      check(incoming.received === incoming.size, 'Wrong final byte count.');
      this.finishing = true;
      if (epoch !== this.epoch) return;
      const blob = new Blob(incoming.chunks, { type: incoming.mime });
      incoming.chunks.length = 0; // Release chunk array references immediately
      this.control({ type: 'file-received', id: incoming.id });
      clearTimeout(this.receiveTimer);
      this.incoming = undefined;
      this.finishing = false;
      this.update({ receiving: null });
      this.onFile?.({ id: incoming.id, name: incoming.name, mimeType: incoming.mime, size: incoming.size, blob });
      return;
    }

    if (value.type === 'file-error') {
      check(this.ack && value.id === this.ack.id, 'Unexpected file rejection.');
      const reason = typeof value.reason === 'string' ? value.reason.slice(0, 120) : 'Receiver rejected file.';
      this.ack.reject(new Error(reason));
      this.ack = undefined;
      return;
    }

    if (value.type === 'file-received') {
      check(this.ack && value.id === this.ack.id, 'Unexpected file receipt.');
      this.ack.resolve();
      this.ack = undefined;
      return;
    }

    throw new Error('Unsupported peer message.');
  }

  sendText(text: string, id: string = crypto.randomUUID()) {
    this.ready();
    check(!this.state.sending, 'Wait for the current file transfer.');
    check(encoder.encode(text).length <= MAX_TEXT_BYTES, 'Text is limited to 64 KiB.');
    this.control({ type: 'text', id, text });
  }

  private async drain(epoch: number) {
    check(epoch === this.epoch && this.channel?.readyState === 'open', 'Peer disconnected.');
    const channel = this.channel;
    if (channel.bufferedAmount <= HIGH_WATER - CHUNK_BYTES) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        channel.removeEventListener('bufferedamountlow', low);
        channel.removeEventListener('close', closed);
        channel.removeEventListener('error', closed);
        error ? reject(error) : resolve();
      };
      const low = () => {
        if (channel.bufferedAmount <= LOW_WATER) finish();
      };
      const closed = () => finish(new Error('Connection closed during transfer.'));
      const timer = setTimeout(() => finish(new Error('Transfer stalled.')), 30000);
      channel.addEventListener('bufferedamountlow', low);
      channel.addEventListener('close', closed);
      channel.addEventListener('error', closed);
      low();
    });
    check(epoch === this.epoch, 'Connection closed during transfer.');
  }

  async sendFile(file: File, id: string = crypto.randomUUID(), onProgress?: (bytes: number) => void) {
    const epoch = this.epoch;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let started = false;
    try {
      validateSendFile(file);
      check(this.channel?.readyState === 'open', 'DataChannel not open.');
      this.ready();
      check(!this.state.sending, 'Another file is sending.');

      const name = file.name || 'screenshot.png';
      const mime = file.type || 'application/octet-stream';
      started = true;
      this.update({ sending: { id, name, size: file.size, direction: 'send', phase: 'sending', bytes: 0 } });

      const receipt = new Promise<void>((resolve, reject) => {
        this.ack = { id, resolve, reject };
      });
      void receipt.catch(() => {});

      this.control({ type: 'file-start', id, name, mime, size: file.size });

      let lastReport = 0;
      for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
        await this.drain(epoch);
        let bytes: ArrayBuffer;
        try {
          bytes = await file.slice(offset, offset + CHUNK_BYTES).arrayBuffer();
        } catch {
          throw new Error('Could not read file.');
        }
        check(epoch === this.epoch && this.channel?.readyState === 'open', 'Peer disconnected.');
        check(bytes.byteLength === Math.min(CHUNK_BYTES, file.size - offset), 'Could not read complete file.');
        this.sendRaw(bytes);

        const transferred = offset + bytes.byteLength;
        const now = performance.now();
        if (transferred === file.size || now - lastReport >= 60) {
          lastReport = now;
          this.update({ sending: { id, name, size: file.size, direction: 'send', phase: 'sending', bytes: transferred } });
          onProgress?.(transferred);
        }
      }

      await this.drain(epoch);
      this.control({ type: 'file-end', id });
      this.update({ sending: { id, name, size: file.size, direction: 'send', phase: 'verifying', bytes: file.size } });

      timer = setTimeout(() => this.ack?.reject(new Error('Receiver verification timed out.')), 30000);
      await receipt;
      check(epoch === this.epoch, 'Peer disconnected.');
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Transfer failed.';
      this.update({ error: reason });
      if (started && epoch === this.epoch) this.fail(error);
      throw new Error(reason);
    } finally {
      clearTimeout(timer);
      if (started && epoch === this.epoch) {
        this.ack = undefined;
        this.update({ sending: null });
      }
    }
  }
}
