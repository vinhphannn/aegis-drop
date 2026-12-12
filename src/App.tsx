import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  OnlineRoom,
  deriveRoomKey,
  isValidRoomId,
  loadPersonalRoom,
  normalizeRoomId,
  randomRoomId,
  resolveInitialRoom,
  savePersonalRoom,
} from './room';
import type { RoomMode } from './room';
import { validateSendFile } from './transfer';
import { fileBadge, isPreviewImage, makeFullTextPreview, makeTextSnippet, makeThumbnail } from './preview';

type FeedItem =
  | { id: string; kind: 'text'; text: string; time: number; direction: 'in' | 'out'; from?: string }
  | {
      id: string;
      kind: 'file';
      name: string;
      mimeType: string;
      size: number;
      time: number;
      direction: 'in' | 'out';
      from?: string;
      status: 'sending' | 'saved' | 'pending' | 'sent' | 'failed';
      badge: string;
      previewUrl?: string;
      snippet?: string;
      fullSnippet?: string;
      pendingUrl?: string;
      error?: string;
    };

function formatSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(ts: number) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatRemaining(expiresAt: number, now: number) {
  const mins = Math.max(0, Math.ceil((expiresAt - now) / 60000));
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  return `${mins}m`;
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
  const initialRef = useRef<ReturnType<typeof resolveInitialRoom> | null>(null);
  if (!initialRef.current) initialRef.current = resolveInitialRoom();

  const [roomConfig, setRoomConfig] = useState<RoomMode>(initialRef.current.config);
  const [text, setText] = useState('');
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [autoSave, setAutoSave] = useState(false);
  const autoSaveRef = useRef(false);
  autoSaveRef.current = autoSave;

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [qr, setQr] = useState('');
  const [roomUrl, setRoomUrl] = useState('');
  const [shareOpen, setShareOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [viewerItem, setViewerItem] = useState<Extract<FeedItem, { kind: 'file' }> | null>(null);

  const savedPersonal = loadPersonalRoom();
  const [roomInput, setRoomInput] = useState(savedPersonal?.roomId ?? initialRef.current.config.roomId);
  const [pinInput, setPinInput] = useState('');
  const [hasSavedPin, setHasSavedPin] = useState(!!savedPersonal?.roomKey);
  const [settingsError, setSettingsError] = useState('');

  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState(
    initialRef.current.expiredLink ? 'Temporary link expired. Switched back to your personal room.' : '',
  );
  const [now, setNow] = useState(() => Date.now());
  const [, refresh] = useState(0);

  const roomRef = useRef<OnlineRoom | null>(null);
  const fileBusy = useRef(false);
  const dragDepth = useRef(0);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const panelRoot = useRef<HTMLDivElement>(null);
  const pendingUrls = useRef(new Set<string>());
  const previewUrls = useRef(new Set<string>());

  function pushFeed(item: FeedItem) {
    setFeed(prev => {
      const next = [item, ...prev];
      if (next.length > 20) {
        for (const dropped of next.slice(20)) {
          if (dropped.kind === 'file') {
            if (dropped.previewUrl) {
              URL.revokeObjectURL(dropped.previewUrl);
              previewUrls.current.delete(dropped.previewUrl);
            }
            if (dropped.pendingUrl) {
              URL.revokeObjectURL(dropped.pendingUrl);
              pendingUrls.current.delete(dropped.pendingUrl);
            }
          }
        }
      }
      return next.slice(0, 20);
    });
  }

  useEffect(() => {
    const room = new OnlineRoom(roomConfig, {
      onText: ({ id, text: incomingText, from }) => {
        pushFeed({ id, kind: 'text', text: incomingText, time: Date.now(), direction: 'in', from });
      },
      onFile: ({ id, name, mimeType, size, blob, from }) => {
        const url = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'));
        const badge = fileBadge(mimeType, name);
        const isAuto = autoSaveRef.current;
        if (isAuto) {
          triggerDownload(url, name, 1000);
          pushFeed({ id, kind: 'file', name, mimeType, size, time: Date.now(), direction: 'in', from, status: 'saved', badge });
        } else {
          pendingUrls.current.add(url);
          pushFeed({ id, kind: 'file', name, mimeType, size, time: Date.now(), direction: 'in', from, status: 'pending', badge, pendingUrl: url });
        }
        void Promise.all([
          makeThumbnail(blob, mimeType, name),
          makeTextSnippet(blob, mimeType, name),
          makeFullTextPreview(blob, mimeType, name),
        ]).then(([previewUrl, snippet, fullSnippet]) => {
          if (previewUrl) previewUrls.current.add(previewUrl);
          if (!previewUrl && !snippet) return;
          setFeed(prev => prev.map(entry => (entry.id === id && entry.kind === 'file' ? { ...entry, previewUrl, snippet, fullSnippet } : entry)));
        });
      },
      onChange: () => refresh(n => n + 1),
      onError: msg => setMessage(msg),
    });

    roomRef.current = room;
    setRoomUrl(room.roomUrl);
    refresh(n => n + 1);
    QRCode.toDataURL(room.roomUrl, { width: 220, margin: 2 })
      .then(setQr)
      .catch(() => setMessage('QR unavailable.'));

    return () => {
      for (const url of pendingUrls.current) URL.revokeObjectURL(url);
      pendingUrls.current.clear();
      for (const url of previewUrls.current) URL.revokeObjectURL(url);
      previewUrls.current.clear();
      room.dispose();
      roomRef.current = null;
    };
  }, [roomConfig]);

  useEffect(() => {
    if (roomConfig.mode !== 'temp' || !roomConfig.expiresAt) return;
    const timer = setInterval(() => {
      const currentNow = Date.now();
      setNow(currentNow);
      if (currentNow >= roomConfig.expiresAt!) {
        returnToPersonal('Temporary room expired. Returned to your personal room.');
      }
    }, 15000);
    return () => clearInterval(timer);
  }, [roomConfig]);

  useEffect(() => {
    if (!shareOpen) return;
    const close = (event: PointerEvent) => {
      if (!panelRoot.current?.contains(event.target as Node)) setShareOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShareOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [shareOpen]);

  useEffect(() => {
    if (!settingsOpen && !viewerItem) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSettingsOpen(false);
        setViewerItem(null);
      }
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [settingsOpen, viewerItem]);

  useEffect(() => {
    const input = composerInput.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(128, Math.max(36, input.scrollHeight))}px`;
  }, [text]);

  function returnToPersonal(notice = '') {
    const saved = loadPersonalRoom() ?? { roomId: randomRoomId(), roomKey: '' };
    savePersonalRoom(saved);
    setFeed([]);
    setMessage(notice);
    setRoomConfig({ mode: 'personal', ...saved });
  }

  async function savePersonalSettings(event: React.FormEvent) {
    event.preventDefault();
    const cleanRoom = normalizeRoomId(roomInput);
    if (!isValidRoomId(cleanRoom)) {
      setSettingsError('Room name must be 3–24 chars (a-z, 0-9, -, _).');
      return;
    }
    const key = pinInput.trim() ? await deriveRoomKey(cleanRoom, pinInput) : '';
    savePersonalRoom({ roomId: cleanRoom, roomKey: key });
    setRoomInput(cleanRoom);
    setPinInput('');
    setHasSavedPin(!!key);
    setSettingsError('');
    setFeed([]);
    setMessage('');
    setRoomConfig({ mode: 'personal', roomId: cleanRoom, roomKey: key });
    setSettingsOpen(false);
  }

  function startTempRoom(hours: number) {
    const tempId = randomRoomId('tmp-');
    const expiresAt = Date.now() + hours * 3600 * 1000;
    setNow(Date.now());
    setFeed([]);
    setMessage('');
    setRoomConfig({ mode: 'temp', roomId: tempId, roomKey: '', expiresAt });
    setSettingsOpen(false);
    setShareOpen(true);
  }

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
        const mime = file.type || 'application/octet-stream';
        const badge = fileBadge(mime, name);
        try {
          validateSendFile(file);
          pushFeed({ id, kind: 'file', name, mimeType: mime, size: file.size, time: Date.now(), direction: 'out', status: 'sending', badge });
          void Promise.all([
            makeThumbnail(file, mime, name),
            makeTextSnippet(file, mime, name),
            makeFullTextPreview(file, mime, name),
          ]).then(([previewUrl, snippet, fullSnippet]) => {
            if (previewUrl) previewUrls.current.add(previewUrl);
            if (!previewUrl && !snippet) return;
            setFeed(prev => prev.map(entry => (entry.id === id && entry.kind === 'file' ? { ...entry, previewUrl, snippet, fullSnippet } : entry)));
          });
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
      pushFeed({ id: crypto.randomUUID(), kind: 'text', text, time: Date.now(), direction: 'out' });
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
      })
      .catch(() => setMessage('Copy failed.'));
  }

  async function copyOriginalImage(id: string, url: string, mimeType: string) {
    try {
      const pngPromise = (async () => {
        const res = await fetch(url);
        const blob = await res.blob();
        if (mimeType === 'image/png') return blob;
        const imgUrl = URL.createObjectURL(blob);
        try {
          const img = new Image();
          img.src = imgUrl;
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          canvas.getContext('2d')!.drawImage(img, 0, 0);
          return await new Promise<Blob>((resolve, reject) =>
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png'),
          );
        } finally {
          URL.revokeObjectURL(imgUrl);
        }
      })();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
      setCopiedId(id);
    } catch {
      setMessage('Copy image unavailable.');
    }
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
    for (const url of previewUrls.current) URL.revokeObjectURL(url);
    previewUrls.current.clear();
    setFeed([]);
    setMessage('');
  }

  async function pasteFromClipboard() {
    try {
      if (typeof navigator.clipboard?.read === 'function') {
        const items = await navigator.clipboard.read();
        const files: File[] = [];
        let clipText = '';
        for (const item of items) {
          const imageType = item.types.find(t => t.startsWith('image/'));
          if (imageType) {
            const blob = await item.getType(imageType);
            const ext = imageType.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
            files.push(new File([blob], `clipboard.${ext}`, { type: imageType }));
          } else if (!clipText && item.types.includes('text/plain')) {
            clipText = await (await item.getType('text/plain')).text();
          }
        }
        if (files.length) {
          void sendFiles(files);
          return;
        }
        if (clipText) {
          setText(current => current + clipText);
          composerInput.current?.focus();
          return;
        }
      } else if (typeof navigator.clipboard?.readText === 'function') {
        const clipText = await navigator.clipboard.readText();
        if (clipText) {
          setText(current => current + clipText);
          composerInput.current?.focus();
          return;
        }
      }
      setMessage('Clipboard is empty.');
    } catch {
      setMessage('Clipboard access denied or empty.');
    }
  }

  const connectedPeers = roomRef.current?.getConnectedPeers() ?? [];
  const activeTransfers = roomRef.current?.getActiveTransfers() ?? [];

  return (
    <main className="shell">
      <header>
        <div className="brand-group">
          <img className="brand-logo" src="/aegis-drop/aegis-symbol.webp" alt="AEGIS" width="22" height="20" />
          <span className="brand">AEGIS DROP</span>
          <span className={`status-pill ${connectedPeers.length > 0 ? 'online' : ''}`}>
            {connectedPeers.length > 0 ? `● ${connectedPeers.length} online` : '○ Waiting…'}
          </span>
        </div>
        <div className="header-actions" ref={panelRoot}>
          <button
            className="header-btn"
            aria-expanded={shareOpen}
            onClick={() => {
              setShareOpen(v => !v);
              setSettingsOpen(false);
            }}
          >
            Share
          </button>
          <button
            className="header-btn"
            aria-expanded={settingsOpen}
            onClick={() => {
              setSettingsOpen(true);
              setShareOpen(false);
              setSettingsError('');
            }}
          >
            Settings
          </button>
          {feed.length > 0 && (
            <button className="header-btn" onClick={clearFeed}>
              Clear
            </button>
          )}

          {shareOpen && (
            <div className="popover share" role="dialog" aria-label="Share room link">
              <span className="share-tag">
                {roomConfig.mode === 'temp'
                  ? `Guest link · ${formatRemaining(roomConfig.expiresAt!, now)} left`
                  : `Personal · ${roomConfig.roomId}`}
              </span>
              {qr && <img src={qr} alt="Room QR code" />}
              <div className="share-actions">
                <button
                  className={`action-btn primary-chip ${copiedId === 'share-link' ? 'copied' : ''}`}
                  disabled={!roomUrl}
                  onClick={() => copyText('share-link', roomUrl)}
                >
                  {copiedId === 'share-link' ? 'Copied ✓' : 'Copy link'}
                </button>
                {roomConfig.mode === 'personal' ? (
                  <button className="action-btn" onClick={() => startTempRoom(1)}>
                    Guest link (1h)
                  </button>
                ) : (
                  <button className="action-btn" onClick={() => returnToPersonal()}>
                    Back to Personal
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </header>

      {roomConfig.mode === 'temp' && roomConfig.expiresAt && (
        <div className="temp-banner" role="status">
          <span>
            ⏱ Temporary room <strong>{roomConfig.roomId}</strong> · expires in {formatRemaining(roomConfig.expiresAt, now)}
          </span>
          <button className="banner-btn" onClick={() => returnToPersonal()}>
            Back to Personal
          </button>
        </div>
      )}

      <section className="online-bar" aria-label="Online devices">
        <span className="device-chip self">● {roomRef.current?.localDevice.label ?? 'This device'} (You)</span>
        {connectedPeers.map(({ id, store }) => (
          <span className="device-chip online" key={id}>
            ● {store.getSnapshot().device?.label ?? 'Device'}
          </span>
        ))}
        {connectedPeers.length === 0 && <span className="online-hint">Open Share → scan QR on another device</span>}
      </section>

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
          title="Send files or photos"
          onClick={() => picker.current?.click()}
        >
          +
        </button>
        <button
          type="button"
          className="paste-btn"
          aria-label="Paste from clipboard"
          title="Paste image or text from clipboard"
          onClick={() => {
            void pasteFromClipboard();
          }}
        >
          Paste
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
            <article className={`item-text dir-${item.direction}`} key={item.id}>
              <div className="item-head">
                <span className="item-dir">{item.direction === 'out' ? 'Sent' : item.from ?? 'Received'}</span>
                <span className="item-time">{formatTime(item.time)}</span>
              </div>
              <pre>{item.text}</pre>
              <div className="item-actions">
                <button className={`action-btn ${copiedId === item.id ? 'copied' : ''}`} onClick={() => copyText(item.id, item.text)}>
                  {copiedId === item.id ? 'Copied ✓' : 'Copy'}
                </button>
              </div>
            </article>
          ) : (
            <article className={`${item.previewUrl ? 'item-image' : 'item-file'} dir-${item.direction}`} key={item.id}>
              <div className="item-head">
                <span className="item-dir">{item.direction === 'out' ? 'Sent' : item.from ?? 'Received'}</span>
                <span className="item-time">{formatTime(item.time)}</span>
              </div>
              {item.previewUrl && (
                <img
                  className="preview zoomable"
                  src={item.previewUrl}
                  alt={item.name}
                  title="Tap to zoom"
                  onClick={() => setViewerItem(item)}
                />
              )}
              {item.snippet && (
                <pre
                  className="file-snippet clickable"
                  title="Tap to expand"
                  onClick={() => setViewerItem(item)}
                >
                  {item.snippet}
                </pre>
              )}
              <div className="file-meta">
                {!item.previewUrl && <span className="file-badge">{item.badge}</span>}
                <p>
                  {item.name} <small>{formatSize(item.size)}</small>
                </p>
              </div>
              <p className={item.status === 'failed' ? 'error' : 'progress'} role="status">
                {item.status === 'sending' && 'Sending…'}
                {item.status === 'sent' && 'Sent ✓'}
                {item.status === 'saved' && 'Saved ✓'}
                {item.status === 'pending' && 'Ready to save'}
                {item.status === 'failed' && `Failed — ${item.error}`}
              </p>
              {item.status === 'pending' && item.pendingUrl && (
                <div className="item-actions">
                  {isPreviewImage(item.mimeType, item.name) &&
                    typeof ClipboardItem !== 'undefined' &&
                    typeof navigator.clipboard?.write === 'function' && (
                      <button
                        className={`action-btn ${copiedId === item.id ? 'copied' : ''}`}
                        onClick={() => void copyOriginalImage(item.id, item.pendingUrl!, item.mimeType)}
                      >
                        {copiedId === item.id ? 'Copied ✓' : 'Copy'}
                      </button>
                    )}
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

      {viewerItem && (
        <div
          className="modal-backdrop viewer-backdrop"
          onPointerDown={event => {
            if (event.target === event.currentTarget) setViewerItem(null);
          }}
        >
          <div className="viewer-sheet" role="dialog" aria-modal="true" aria-label={viewerItem.name}>
            <div className="modal-head">
              <div className="viewer-title">
                <strong>{viewerItem.name}</strong>
                <small>{formatSize(viewerItem.size)}</small>
              </div>
              <button className="close-btn" aria-label="Close preview" onClick={() => setViewerItem(null)}>
                ✕
              </button>
            </div>
            {viewerItem.previewUrl && (
              <>
                <img className="viewer-img" src={viewerItem.previewUrl} alt={viewerItem.name} />
                {viewerItem.pendingUrl &&
                  typeof ClipboardItem !== 'undefined' &&
                  typeof navigator.clipboard?.write === 'function' && (
                    <div className="viewer-actions">
                      <button
                        className={`action-btn ${copiedId === `viewer-${viewerItem.id}` ? 'copied' : ''}`}
                        onClick={() => void copyOriginalImage(`viewer-${viewerItem.id}`, viewerItem.pendingUrl!, viewerItem.mimeType)}
                      >
                        {copiedId === `viewer-${viewerItem.id}` ? 'Copied ✓' : 'Copy original'}
                      </button>
                    </div>
                  )}
              </>
            )}
            {(viewerItem.fullSnippet || viewerItem.snippet) && (
              <>
                <pre className="viewer-code">{viewerItem.fullSnippet ?? viewerItem.snippet}</pre>
                <div className="viewer-actions">
                  <button
                    className={`action-btn ${copiedId === `viewer-${viewerItem.id}` ? 'copied' : ''}`}
                    onClick={() => copyText(`viewer-${viewerItem.id}`, viewerItem.fullSnippet ?? viewerItem.snippet ?? '')}
                  >
                    {copiedId === `viewer-${viewerItem.id}` ? 'Copied ✓' : 'Copy content'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {settingsOpen && (
        <div
          className="modal-backdrop"
          onPointerDown={event => {
            if (event.target === event.currentTarget) setSettingsOpen(false);
          }}
        >
          <div className="modal-sheet" role="dialog" aria-modal="true" aria-label="Settings">
            <div className="modal-head">
              <h2>Settings</h2>
              <button className="close-btn" aria-label="Close settings" onClick={() => setSettingsOpen(false)}>
                ✕
              </button>
            </div>

            <form className="settings-section" onSubmit={savePersonalSettings}>
              <div className="section-title">
                <span>Personal Room</span>
                {hasSavedPin && <span className="pin-badge">PIN active ✓</span>}
              </div>
              <p className="section-desc">Saved on this device so you can pin the app and reconnect automatically.</p>
              <div className="field-row">
                <label>
                  <span>Room code</span>
                  <input
                    type="text"
                    value={roomInput}
                    onChange={e => setRoomInput(e.target.value)}
                    placeholder="e.g. nha-tui"
                    autoCapitalize="off"
                    autoCorrect="off"
                  />
                </label>
                <label>
                  <span>PIN (optional)</span>
                  <input
                    type="password"
                    inputMode="numeric"
                    value={pinInput}
                    onChange={e => setPinInput(e.target.value)}
                    placeholder={hasSavedPin ? 'Enter new PIN or leave blank to clear' : 'Optional PIN'}
                  />
                </label>
              </div>
              {settingsError && <p className="settings-error">{settingsError}</p>}
              <button type="submit" className="primary-btn">
                Save & Connect
              </button>
            </form>

            <div className="settings-section row-between">
              <div>
                <div className="section-title">Auto-save files</div>
                <p className="section-desc">Download incoming files automatically without clicking Save.</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={autoSave}
                className={`switch ${autoSave ? 'on' : ''}`}
                onClick={() => setAutoSave(v => !v)}
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
