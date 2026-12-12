const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;
const TEXT_EXT =
  /\.(txt|md|markdown|json|ya?ml|toml|ini|env|log|csv|tsv|xml|html?|css|scss|less|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|c|cpp|h|hpp|cs|php|sh|bash|zsh|sql|vue|svelte)$/i;

export function isPreviewImage(mime: string, name: string): boolean {
  if (['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp'].includes(mime)) return true;
  return IMAGE_EXT.test(name);
}

export function isPreviewText(mime: string, name: string): boolean {
  if (mime.startsWith('text/')) return true;
  if (['application/json', 'application/javascript', 'application/typescript', 'application/xml'].includes(mime)) return true;
  return TEXT_EXT.test(name);
}

export function fileBadge(mime: string, name: string): string {
  const ext = name.split('.').pop()?.trim().toUpperCase();
  if (mime === 'application/pdf' || ext === 'PDF') return 'PDF';
  if (ext && ext.length <= 5 && /^[A-Z0-9]+$/.test(ext)) return ext;
  if (isPreviewImage(mime, name)) return 'IMG';
  if (isPreviewText(mime, name)) return 'TXT';
  return 'FILE';
}

export async function makeThumbnail(blob: Blob, mime: string, name: string): Promise<string | undefined> {
  if (!isPreviewImage(mime, name) || blob.size === 0 || blob.size > 32 * 1024 * 1024) return undefined;
  let sourceUrl = '';
  try {
    const maxW = 1200;
    const maxH = 900;
    let width = 0;
    let height = 0;
    let drawSource: CanvasImageSource;
    let closeBitmap: (() => void) | undefined;

    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob);
      width = bitmap.width;
      height = bitmap.height;
      drawSource = bitmap;
      closeBitmap = () => bitmap.close();
    } else {
      sourceUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.src = sourceUrl;
      await img.decode();
      width = img.naturalWidth;
      height = img.naturalHeight;
      drawSource = img;
    }

    try {
      if (!width || !height) return undefined;
      const scale = Math.min(1, maxW / width, maxH / height);
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(drawSource, 0, 0, w, h);
      const thumbBlob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.8));
      return thumbBlob ? URL.createObjectURL(thumbBlob) : undefined;
    } finally {
      closeBitmap?.();
    }
  } catch {
    return undefined;
  } finally {
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  }
}

export async function makeTextSnippet(blob: Blob, mime: string, name: string): Promise<string | undefined> {
  if (!isPreviewText(mime, name) || blob.size === 0) return undefined;
  try {
    const raw = await blob.slice(0, 1536).text();
    // Skip binary-looking content with NUL bytes
    if (raw.includes('\u0000')) return undefined;
    const normalized = raw.replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n').slice(0, 8);
    let snippet = lines.join('\n').trimEnd();
    if (!snippet) return undefined;
    const truncated = blob.size > 1536 || normalized.split('\n').length > 8;
    if (snippet.length > 420) {
      snippet = snippet.slice(0, 420).trimEnd();
      return `${snippet}\n…`;
    }
    return truncated ? `${snippet}\n…` : snippet;
  } catch {
    return undefined;
  }
}

export async function makeFullTextPreview(blob: Blob, mime: string, name: string): Promise<string | undefined> {
  if (!isPreviewText(mime, name) || blob.size === 0) return undefined;
  try {
    const raw = await blob.slice(0, 16 * 1024).text();
    if (raw.includes('\u0000')) return undefined;
    const text = raw.replace(/\r\n?/g, '\n').trimEnd();
    if (!text) return undefined;
    return blob.size > 16 * 1024 ? `${text}\n\n… (truncated at 16 KB)` : text;
  } catch {
    return undefined;
  }
}
