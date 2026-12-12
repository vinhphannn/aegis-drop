import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { OnlineRoom } from './room';
import { validateSendFile } from './transfer';

type FeedItem =
  | { id: string; kind: 'text'; text: string; time: number; direction: 'in' | 'out'; from?: string }
  | {
      id: string;
      kind: 'file';
      name: string;
      size: number;
      time: number;
      direction: 'in' | 'out';
      from?: string;
      status: 'sending' | 'saved' | 'pending' | 'sent' | 'failed';
      pendingUrl?: string;
      error?: string;
    };

function formatSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(ts: number) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function triggerDownload(url: string, filename: string, revokeAfterMs = 1000) {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  if (revokeAfterMs >= 0) setTimeout(() => URL.revokeObjectURL(url), revokeAfterMs);
}

export default function App() {
  const [text, setText] = useState('');
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [autoSave, setAutoSave] = useState(true);
  const autoSaveRef = useRef(true);
  autoSaveRef.current = autoSave;

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [qr, setQr] = useState('');
  const [roomUrl, setRoomUrl] = useState('');
  const [panel, setPanel] = useState<'share' | 'devices' | null>(null);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState('');
  const [, refresh] = useState(0);

  const roomRef = useRef<OnlineRoom | null>(null);
  const fileBusy = useRef(false);
  const dragDepth = useRef(0);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const panelRoot = useRef<HTMLDivElement>(null);
  const pendingUrls = useRef(new Set<string>());

  useEffect(() => {
    const room = new OnlineRoom({
      onText: ({ id, text: incomingText, from }) => {
        setFeed(prev => [{ id, kind: 'text' as const, text: incomingText, time: Date.now(), direction: 'in' as const, from }, ...prev].slice(0, 20));
      },
      onFile: ({ id, name, size, blob, from }) => {
        const url = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'));
        if (autoSaveRef.current) {
          triggerDownload(url, name, 1000);
          setFeed(prev => [{ id, kind: 'file' as const, name, size, time: Date.now(), direction: 'in' as const, from, status: 'saved' as const }, ...prev].slice(0, 20));
        } else {
          pendingUrls.current.add(url);
          setFeed(prev => [{ id, kind: 'file' as const, name, size, time: Date.now(), direction: 'in' as const, from, status: 'pending' as const, pendingUrl: url }, ...prev].slice(0, 20));
        }
      },
      onChange: () => refresh(n => n + 1),
      onError: msg => setMessage(msg),
    });

    roomRef.current = room;
    setRoomUrl(room.roomUrl);
    QRCode.toDataURL(room.roomUrl, { width: 220, margin: 2 })
      .then(setQr)
      .catch(() => setMessage('QR unavailable.'));

    return () => {
      for (const url of pendingUrls.current) URL.revokeObjectURL(url);
      pendingUrls.current.clear();
      room.dispose();
      roomRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!panel) return;
    const close = (event: PointerEvent) => {
      if (!panelRoot.current?.contains(event.target as Node)) setPanel(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPanel(null);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [panel]);

  useEffect(() => {
    const input = composerInput.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(128, Math.max(36, input.scrollHeight))}px`;
  }, [text]);

  async function sendFiles(list: File[]) {
    if (!list.length) return;
    const room = roomRef.current;
    if (!room || !room.getConnectedPeers().length) {
      setMessage('No online device connected.');
      return;
    }
    if (fileBusy.current) {
      setMessage('Wait for the current file to finish.');
      return;
    }

    fileBusy.current = true;
    setSending(true);
    setMessage('');
    try {
      for (const file of list) {
        const id = crypto.randomUUID();
        const name = file.name || 'screenshot.png';
        try {
          validateSendFile(file);
          setFeed(prev => [{ id, kind: 'file' as const, name, size: file.size, time: Date.now(), direction: 'out' as const, status: 'sending' as const }, ...prev].slice(0, 20));
          await room.sendFile(file);
          setFeed(prev => prev.map(item => (item.id === id && item.kind === 'file' ? { ...item, status: 'sent' } : item)));
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'Send failed.';
          setMessage(reason);
          setFeed(prev => prev.map(item => (item.id === id && item.kind === 'file' ? { ...item, status: 'failed', error: reason } : item)));
        }
      }
    } finally {
      fileBusy.current = false;
      setSending(false);
    }
  }

  function sendText() {
    if (sending || !text.trim()) return;
    const room = roomRef.current;
    if (!room || !room.getConnectedPeers().length) {
      setMessage('No online device connected.');
      return;
    }
    try {
      room.sendText(text);
      setFeed(prev => [{ id: crypto.randomUUID(), kind: 'text' as const, text, time: Date.now(), direction: 'out' as const }, ...prev].slice(0, 20));
      setText('');
      setMessage('');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not send text.');
    }
  }

  useEffect(() => {
    const hasFiles = (event: DragEvent) => !!event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files');
    const enter = (event: DragEvent) => {
      if (hasFiles(event)) {
        event.preventDefault();
        dragDepth.current++;
        setDragging(true);
      }
    };
    const over = (event: DragEvent) => {
      if (hasFiles(event)) {
        event.preventDefault();
        event.dataTransfer!.dropEffect = 'copy';
        setDragging(true);
      }
    };
    const leave = () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    };
    const clear = () => {
      dragDepth.current = 0;
      setDragging(false);
    };
    const drop = (event: DragEvent) => {
      clear();
      if (!hasFiles(event)) return;
      event.preventDefault();
      void sendFiles(Array.from(event.dataTransfer!.files));
    };
    const paste = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      if (!data) return;
      const list = Array.from(data.files);
      if (list.length) {
        event.preventDefault();
        void sendFiles(list);
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      const pasted = data.getData('text/plain');
      if (pasted) {
        event.preventDefault();
        setText(current => current + pasted);
        composerInput.current?.focus();
      }
    };
    document.addEventListener('dragenter', enter);
    document.addEventListener('dragover', over);
    document.addEventListener('dragleave', leave);
    document.addEventListener('drop', drop);
    document.addEventListener('dragend', clear);
    document.addEventListener('paste', paste);
    window.addEventListener('blur', clear);
    return () => {
      document.removeEventListener('dragenter', enter);
      document.removeEventListener('dragover', over);
      document.removeEventListener('dragleave', leave);
      document.removeEventListener('drop', drop);
      document.removeEventListener('dragend', clear);
      document.removeEventListener('paste', paste);
      window.removeEventListener('blur', clear);
    };
  });

  function copyText(id: string, value: string) {
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopiedId(id);
        setTimeout(() => setCopiedId(current => (current === id ? null : current)), 1500);
      })
      .catch(() => setMessage('Copy failed.'));
  }

  function savePendingFile(item: Extract<FeedItem, { kind: 'file' }>) {
    if (!item.pendingUrl) return;
    triggerDownload(item.pendingUrl, item.name, 1000);
    pendingUrls.current.delete(item.pendingUrl);
    setFeed(prev => prev.map(entry => (entry.id === item.id && entry.kind === 'file' ? { ...entry, status: 'saved', pendingUrl: undefined } : entry)));
  }

  function clearFeed() {
    for (const url of pendingUrls.current) URL.revokeObjectURL(url);
    pendingUrls.current.clear();
    setFeed([]);
    setMessage('');
  }

  const connectedPeers = roomRef.current?.getConnectedPeers() ?? [];
  const activeTransfers = roomRef.current?.getActiveTransfers() ?? [];

  return (
    <main className="shell">
      <header>
        <div className="brand-group">
          <span className="brand">AEGIS DROP</span>
          <span className={`status-pill ${connectedPeers.length > 0 ? 'online' : ''}`}>
            {connectedPeers.length > 0 ? `● ${connectedPeers.length} online` : '○ Waiting…'}
          </span>
        </div>
        <div className="header-actions" ref={panelRoot}>
          <button
            className={`toggle-btn ${autoSave ? 'active' : ''}`}
            aria-pressed={autoSave}
            onClick={() => setAutoSave(v => !v)}
            title="Automatically download received files without keeping them in memory"
          >
            Auto-save: {autoSave ? 'ON' : 'OFF'}
          </button>
          <button aria-expanded={panel === 'devices'} onClick={() => setPanel(panel === 'devices' ? null : 'devices')}>
            Devices ({connectedPeers.length})
          </button>
          <button aria-expanded={panel === 'share'} onClick={() => setPanel(panel === 'share' ? null : 'share')}>
            Share
          </button>
          {feed.length > 0 && <button onClick={clearFeed}>Clear</button>}

          {panel === 'share' && (
            <div className="popover share" role="dialog" aria-label="Share room link">
              {qr && <img src={qr} alt="Room QR code" />}
              <button
                disabled={!roomUrl}
                onClick={() => {
                  void navigator.clipboard.writeText(roomUrl).catch(() => setMessage('Copy failed.'));
                }}
              >
                Copy link
              </button>
            </div>
          )}

          {panel === 'devices' && (
            <div className="popover devices" role="dialog" aria-label="Online devices">
              <h2>Online in this room</h2>
              <div className="device">
                <span>
                  ● {roomRef.current?.localDevice.label ?? 'This device'} <small>(You)</small>
                </span>
              </div>
              {connectedPeers.map(({ id, store }) => (
                <div className="device" key={id}>
                  <span>● {store.getSnapshot().device?.label ?? 'Device'}</span>
                </div>
              ))}
              {connectedPeers.length === 0 && <p className="hint">Open Share → scan QR on another device to connect.</p>}
            </div>
          )}
        </div>
      </header>

      {dragging && (
        <div className="page-drop" aria-hidden="true">
          Drop to send immediately
        </div>
      )}

      <form
        className={`composer ${dragging ? 'dragging' : ''}`}
        onSubmit={event => {
          event.preventDefault();
          sendText();
        }}
      >
        <button
          type="button"
          className="attach"
          aria-label="Send files"
          title="Send files"
          onClick={() => picker.current?.click()}
        >
          +
        </button>
        <textarea
          ref={composerInput}
          rows={1}
          aria-label="Message"
          placeholder="Type text (Enter to send), paste image, or drop file…"
          value={text}
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              sendText();
            }
          }}
        />
        <button type="submit" className="send-button" disabled={sending || !text.trim()} aria-label="Send">
          Send
        </button>
        <input
          hidden
          ref={picker}
          type="file"
          multiple
          onChange={event => {
            void sendFiles(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
      </form>

      {activeTransfers.map(t => {
        const pct = t.size ? Math.floor((t.bytes / t.size) * 100) : 100;
        return (
          <div className="live-transfer" key={`${t.direction}-${t.id}`}>
            <div className="live-transfer-meta">
              <span>
                {t.direction === 'send' ? '↑ Sending' : '↓ Receiving'} {t.name}
              </span>
              <span>{pct}%</span>
            </div>
            <progress value={t.bytes} max={t.size || 1} />
          </div>
        );
      })}

      <section className="items">
        {feed.map(item =>
          item.kind === 'text' ? (
            <article className="item-text" key={item.id}>
              <div className="item-head">
                <span className="item-dir">{item.direction === 'out' ? 'Sent' : item.from ?? 'Received'}</span>
                <span className="item-time">{formatTime(item.time)}</span>
              </div>
              <pre>{item.text}</pre>
              <div className="item-actions">
                <button className="action-btn" onClick={() => copyText(item.id, item.text)}>
                  {copiedId === item.id ? 'Copied ✓' : 'Copy'}
                </button>
              </div>
            </article>
          ) : (
            <article className="item-file" key={item.id}>
              <div className="item-head">
                <span className="item-dir">{item.direction === 'out' ? 'Sent' : item.from ?? 'Received'}</span>
                <span className="item-time">{formatTime(item.time)}</span>
              </div>
              <p>
                {item.name} <small>{formatSize(item.size)}</small>
              </p>
              <p className={item.status === 'failed' ? 'error' : 'progress'} role="status">
                {item.status === 'sending' && 'Sending…'}
                {item.status === 'sent' && 'Sent ✓'}
                {item.status === 'saved' && 'Saved ✓'}
                {item.status === 'pending' && 'Ready to save'}
                {item.status === 'failed' && `Failed — ${item.error}`}
              </p>
              {item.status === 'pending' && item.pendingUrl && (
                <div className="item-actions">
                  <button className="action-btn" onClick={() => savePendingFile(item)}>
                    Save
                  </button>
                </div>
              )}
            </article>
          ),
        )}
      </section>

      {message && (
        <p role="status" className="error">
          {message}
        </p>
      )}
    </main>
  );
}
