import Peer from 'peerjs';
import type { DataConnection } from 'peerjs';
import { DirectPeer } from './transfer';
import type { ReceivedFileEvent } from './transfer';

const ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const STORAGE_KEY = 'aegis-drop-room-v1';
const ROOM_RE = /^[a-z0-9][a-z0-9_-]{2,23}$/;

export interface PersonalRoomConfig {
  roomId: string;
  roomKey: string;
}

export interface RoomMode {
  mode: 'personal' | 'temp';
  roomId: string;
  roomKey: string;
  expiresAt?: number;
}

export function randomRoomId(prefix = ''): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return prefix + Array.from(bytes, b => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join('');
}

export function normalizeRoomId(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

export function isValidRoomId(id: string): boolean {
  return ROOM_RE.test(id);
}

export async function deriveRoomKey(roomId: string, pin: string): Promise<string> {
  const cleanPin = pin.trim();
  if (!cleanPin) return '';
  const data = new TextEncoder().encode(`aegis-drop-v1:${roomId}:${cleanPin}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export function loadPersonalRoom(): PersonalRoomConfig | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.roomId === 'string' && isValidRoomId(parsed.roomId)) {
      return { roomId: parsed.roomId, roomKey: typeof parsed.roomKey === 'string' ? parsed.roomKey : '' };
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

export function savePersonalRoom(config: PersonalRoomConfig) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage errors
  }
}

export function parseHashRoom(): { roomId: string; expiresAt?: number; expired: boolean } | null {
  const hash = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const r = params.get('r');
  if (!r || !isValidRoomId(r)) return null;
  const expRaw = params.get('exp');
  if (expRaw !== null) {
    const exp = Number(expRaw);
    if (!Number.isFinite(exp) || exp <= 0) return null;
    return { roomId: r, expiresAt: exp, expired: Date.now() >= exp };
  }
  return { roomId: r, expired: false };
}

export function resolveInitialRoom(): { config: RoomMode; expiredLink: boolean } {
  const fromHash = parseHashRoom();
  const saved = loadPersonalRoom();

  if (fromHash) {
    if (fromHash.expired) {
      const fallback = saved ?? { roomId: randomRoomId(), roomKey: '' };
      if (!saved) savePersonalRoom(fallback);
      history.replaceState(null, '', `#r=${fallback.roomId}`);
      return { config: { mode: 'personal', ...fallback }, expiredLink: true };
    }
    if (fromHash.expiresAt) {
      return {
        config: { mode: 'temp', roomId: fromHash.roomId, roomKey: '', expiresAt: fromHash.expiresAt },
        expiredLink: false,
      };
    }
    const matchingKey = saved && saved.roomId === fromHash.roomId ? saved.roomKey : '';
    return { config: { mode: 'personal', roomId: fromHash.roomId, roomKey: matchingKey }, expiredLink: false };
  }

  const personal = saved ?? { roomId: randomRoomId(), roomKey: '' };
  if (!saved) savePersonalRoom(personal);
  history.replaceState(null, '', `#r=${personal.roomId}`);
  return { config: { mode: 'personal', ...personal }, expiredLink: false };
}

export function deviceLabel(id: string): string {
  const ua = navigator.userAgent;
  const device = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Macintosh|Mac OS X/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Desktop';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  return `${device} ${browser} · ${id.slice(0, 4)}`;
}

export interface RoomCallbacks {
  onText: (event: { id: string; text: string; from: string }) => void;
  onFile: (event: ReceivedFileEvent & { from: string }) => void;
  onChange: () => void;
  onError: (message: string) => void;
}

export class OnlineRoom {
  readonly roomId: string;
  readonly roomKey: string;
  readonly mode: 'personal' | 'temp';
  readonly expiresAt?: number;
  readonly roomUrl: string;
  readonly localDevice = (() => {
    const id = crypto.randomUUID();
    return { id, label: deviceLabel(id) };
  })();
  private hostId: string;
  private peer?: Peer;
  private isHost = true;
  private alive = true;
  private livePeers = new Map<string, { connection: DataConnection; store: DirectPeer }>();
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private unsubscribers: (() => void)[] = [];
  private retryTimer?: ReturnType<typeof setInterval>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private cleanupListeners?: () => void;
  private claimingHost = false;

  constructor(config: RoomMode, private readonly callbacks: RoomCallbacks) {
    this.mode = config.mode;
    this.roomId = config.roomId;
    this.roomKey = config.roomKey;
    this.expiresAt = config.expiresAt;
    const hash = config.expiresAt ? `#r=${this.roomId}&exp=${config.expiresAt}` : `#r=${this.roomId}`;
    history.replaceState(null, '', hash);
    this.roomUrl = `${location.origin}${location.pathname}${hash}`;
    this.hostId = this.roomKey
      ? `aegis-drop-r5-${this.roomId}-${this.roomKey.slice(0, 12)}`
      : `aegis-drop-r5-${this.roomId}`;
    this.start();
  }

  private start() {
    const options = { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] } };

    const setup = (current: Peer) => {
      current.on('open', () => {
        if (!this.alive || current !== this.peer) return;
        this.claimingHost = false;
        if (!this.isHost) this.connectTo(this.hostId);
      });
      current.on('connection', conn => this.accept(conn));
      current.on('disconnected', () => {
        if (this.alive && current === this.peer && !current.destroyed) {
          current.reconnect();
        }
      });
      current.on('error', error => {
        if (!this.alive || current !== this.peer) return;
        if (this.isHost && error.type === 'unavailable-id') {
          current.destroy();
          this.isHost = false;
          this.claimingHost = false;
          this.peer = new Peer(options);
          setup(this.peer);
        } else if (!this.isHost && error.type === 'peer-unavailable') {
          this.scheduleHostClaim(setup, options);
        } else if (error.type === 'network' || error.type === 'server-error' || error.type === 'socket-error') {
          this.callbacks.onError('Reconnecting…');
        } else {
          this.callbacks.onError('Connection unavailable.');
        }
      });
    };

    this.peer = new Peer(this.hostId, options);
    setup(this.peer);

    this.retryTimer = setInterval(() => {
      if (!this.alive || !this.peer || this.claimingHost) return;
      if (this.peer.destroyed) {
        this.isHost = true;
        this.peer = new Peer(this.hostId, options);
        setup(this.peer);
        return;
      }
      if (this.peer.disconnected) {
        this.peer.reconnect();
        return;
      }
      if (!this.isHost && this.peer.open && !this.livePeers.has(this.hostId)) {
        this.connectTo(this.hostId);
      }
    }, 1500);

    this.heartbeatTimer = setInterval(() => {
      if (!this.alive) return;
      const now = Date.now();
      for (const [peerId, entry] of [...this.livePeers.entries()]) {
        const snap = entry.store.getSnapshot();
        if (snap.status !== 'connected') continue;
        const iceState = entry.connection.peerConnection?.iceConnectionState;
        if (iceState === 'failed' || iceState === 'closed' || entry.store.getDataChannelState() !== 'open') {
          this.dropPeer(peerId);
          continue;
        }
        if (now - entry.store.lastSeen > 10000 && !snap.sending && !snap.receiving) {
          this.dropPeer(peerId);
          continue;
        }
        entry.store.sendPing();
      }
    }, 4000);

    const onWake = () => {
      if (!this.alive) return;
      if (document.visibilityState === 'hidden') return;
      this.wakeUp(setup, options);
    };
    const onBye = () => {
      for (const [, entry] of this.livePeers) entry.store.sendBye();
      this.peer?.destroy();
    };

    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    window.addEventListener('pageshow', onWake);
    window.addEventListener('online', onWake);
    window.addEventListener('pagehide', onBye);
    window.addEventListener('beforeunload', onBye);
    this.cleanupListeners = () => {
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('pageshow', onWake);
      window.removeEventListener('online', onWake);
      window.removeEventListener('pagehide', onBye);
      window.removeEventListener('beforeunload', onBye);
    };
  }

  private scheduleHostClaim(setup: (current: Peer) => void, options: { config: { iceServers: { urls: string }[] } }) {
    if (!this.alive || this.isHost || this.claimingHost) return;
    this.claimingHost = true;
    const jitter = 200 + Math.floor(Math.random() * 400);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      if (!this.alive || this.isHost) {
        this.claimingHost = false;
        return;
      }
      // Keep existing direct peer connections? Reset cleanly to take over HOST_ID
      for (const [id] of [...this.livePeers.entries()]) this.dropPeer(id);
      this.peer?.destroy();
      this.isHost = true;
      this.peer = new Peer(this.hostId, options);
      setup(this.peer);
    }, jitter);
    this.pendingTimers.add(timer);
  }

  private wakeUp(setup: (current: Peer) => void, options: { config: { iceServers: { urls: string }[] } }) {
    if (!this.alive) return;
    // Drop any stale/broken connections immediately
    for (const [peerId, entry] of [...this.livePeers.entries()]) {
      const iceState = entry.connection.peerConnection?.iceConnectionState;
      const dcState = entry.store.getDataChannelState();
      if (iceState === 'failed' || iceState === 'closed' || (entry.store.getSnapshot().status === 'connected' && dcState !== 'open')) {
        this.dropPeer(peerId);
      } else if (entry.store.getSnapshot().status === 'connected') {
        const probeAt = Date.now();
        entry.store.sendPing();
        const checkTimer = setTimeout(() => {
          this.pendingTimers.delete(checkTimer);
          const current = this.livePeers.get(peerId);
          if (this.alive && current && current.store.lastSeen < probeAt) {
            this.dropPeer(peerId);
            if (!this.isHost && this.peer?.open) this.connectTo(this.hostId);
          }
        }, 2500);
        this.pendingTimers.add(checkTimer);
      }
    }

    if (!this.peer || this.peer.destroyed) {
      this.isHost = true;
      this.claimingHost = false;
      this.peer = new Peer(this.hostId, options);
      setup(this.peer);
      return;
    }
    if (this.peer.disconnected) {
      this.peer.reconnect();
    } else if (!this.isHost && this.peer.open && !this.livePeers.has(this.hostId)) {
      this.connectTo(this.hostId);
    }
  }

  private dropPeer(peerId: string) {
    const entry = this.livePeers.get(peerId);
    if (!entry) return;
    this.livePeers.delete(peerId);
    entry.store.disconnect();
    if (this.alive) {
      this.broadcastPeers();
      this.callbacks.onChange();
    }
  }

  private connectTo(id: string) {
    if (!this.alive || !this.peer || id === this.peer.id || this.livePeers.has(id)) return;
    const conn = this.peer.connect(id, {
      label: 'aegis-drop-v4',
      reliable: true,
      serialization: 'raw',
      metadata: { session: crypto.randomUUID() },
    });
    this.accept(conn);
  }

  private broadcastPeers() {
    if (!this.isHost) return;
    const connected = [...this.livePeers.entries()].filter(([, entry]) => entry.store.getSnapshot().status === 'connected');
    const ids = connected.map(([id]) => id);
    for (const [, entry] of connected) entry.store.sendPeers(ids);
  }

  private accept(connection: DataConnection) {
    if (this.livePeers.has(connection.peer)) {
      connection.close();
      return;
    }
    const store = new DirectPeer(this.localDevice);
    this.livePeers.set(connection.peer, { connection, store });

    store.onText = event => {
      this.callbacks.onText({ ...event, from: store.getSnapshot().device?.label ?? 'Device' });
    };
    store.onFile = event => {
      this.callbacks.onFile({ ...event, from: store.getSnapshot().device?.label ?? 'Device' });
    };
    store.onBye = () => {
      if (this.livePeers.get(connection.peer)?.connection === connection) {
        this.dropPeer(connection.peer);
      }
    };
    if (connection.peer === this.hostId) {
      store.onPeers = ids => {
        for (const id of ids) {
          if (this.peer && this.peer.id < id) this.connectTo(id);
        }
      };
    }

    const timeout = setTimeout(() => {
      this.pendingTimers.delete(timeout);
      if (store.getSnapshot().status !== 'connected') {
        if (this.livePeers.get(connection.peer)?.connection === connection) {
          this.livePeers.delete(connection.peer);
        }
        connection.close();
      }
    }, 6000);
    this.pendingTimers.add(timeout);

    const pc = connection.peerConnection;
    const onIceChange = () => {
      if (!this.alive) return;
      if (pc?.iceConnectionState === 'failed' || pc?.iceConnectionState === 'closed') {
        if (this.livePeers.get(connection.peer)?.connection === connection) {
          this.dropPeer(connection.peer);
        }
      }
    };
    pc?.addEventListener('iceconnectionstatechange', onIceChange);

    let previous = store.getSnapshot().status;
    this.unsubscribers.push(
      store.subscribe(() => {
        if (!this.alive) return;
        this.callbacks.onChange();
        const status = store.getSnapshot().status;
        if (previous !== status) {
          previous = status;
          if (status === 'connected') {
            this.callbacks.onError('');
            this.broadcastPeers();
          } else if (store.getSnapshot().error) {
            this.callbacks.onError(store.getSnapshot().error!);
          }
        }
      }),
    );

    connection.on('open', () => {
      clearTimeout(timeout);
      this.pendingTimers.delete(timeout);
      if (!this.alive) return;
      if (typeof connection.metadata?.session !== 'string') {
        connection.close();
        return;
      }
      store.connect(connection, connection.metadata.session);
    });

    connection.on('close', () => {
      clearTimeout(timeout);
      this.pendingTimers.delete(timeout);
      pc?.removeEventListener('iceconnectionstatechange', onIceChange);
      if (this.livePeers.get(connection.peer)?.connection === connection) {
        this.dropPeer(connection.peer);
      }
    });

    connection.on('error', () => {
      store.disconnect();
    });
  }

  getConnectedPeers(): { id: string; store: DirectPeer }[] {
    return [...this.livePeers.entries()]
      .filter(([, entry]) => entry.store.getSnapshot().status === 'connected')
      .map(([id, entry]) => ({ id, store: entry.store }));
  }

  getActiveTransfers() {
    const list = [];
    for (const [, entry] of this.livePeers) {
      const snap = entry.store.getSnapshot();
      if (snap.sending) list.push(snap.sending);
      if (snap.receiving) list.push(snap.receiving);
    }
    return list;
  }

  sendText(text: string): number {
    const connected = this.getConnectedPeers();
    const id = crypto.randomUUID();
    for (const { store } of connected) store.sendText(text, id);
    return connected.length;
  }

  async sendFile(file: File, onProgress?: (bytes: number) => void): Promise<number> {
    const connected = this.getConnectedPeers();
    if (!connected.length) throw new Error('No online device connected.');
    const id = crypto.randomUUID();
    await Promise.all(connected.map(({ store }) => store.sendFile(file, id, onProgress)));
    return connected.length;
  }

  dispose() {
    this.alive = false;
    clearInterval(this.retryTimer);
    clearInterval(this.heartbeatTimer);
    this.cleanupListeners?.();
    this.pendingTimers.forEach(clearTimeout);
    this.unsubscribers.forEach(off => off());
    for (const [, entry] of this.livePeers) {
      entry.store.sendBye();
      entry.store.disconnect();
    }
    this.livePeers.clear();
    this.peer?.destroy();
  }
}
