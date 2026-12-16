import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
};

const AUDIO_FORMAT = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
};

const VALID_IMAGE_DETAILS = new Set(['auto', 'low', 'high']);

export function getMaxMediaBytes() {
  const rawMb = Number(process.env.AGY_LLM_DOCK_MAX_MEDIA_MB);
  const mb = Number.isFinite(rawMb) && rawMb > 0 ? rawMb : 20;
  return Math.floor(mb * 1024 * 1024);
}

export function normalizeImageDetail(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return VALID_IMAGE_DETAILS.has(val) ? val : 'auto';
}

export function detectMimeByMagic(buf) {
  if (!buf || buf.length === 0) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6 && buf.subarray(0, 3).toString('ascii') === 'GIF') {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav';
  }
  if (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
    return 'audio/mpeg';
  }
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    return 'audio/mpeg';
  }
  return null;
}

function inferMimeByExt(filePath) {
  return EXT_MIME[path.extname(filePath).toLowerCase()] || null;
}

function fileLabel(filePath) {
  return path.basename(filePath).slice(0, 60);
}

function normalizeLocalPath(src, cwd) {
  if (/^file:\/\//i.test(src)) {
    return fileURLToPath(src);
  }
  return path.isAbsolute(src) ? src : path.resolve(cwd, src);
}

async function readLocalFile(absPath, kind, maxBytes) {
  let stat;
  try {
    stat = await fs.stat(absPath);
  } catch {
    throw new Error(`[${kind}] 找不到本地文件: ${absPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`[${kind}] 不是普通文件: ${absPath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `[${kind}] 文件过大 (${(stat.size / 1048576).toFixed(1)}MB > ${Math.round(maxBytes / 1048576)}MB 上限): ${absPath}。可通过环境变量 AGY_LLM_DOCK_MAX_MEDIA_MB 调整。`
    );
  }
  const buf = await fs.readFile(absPath);
  const mime = detectMimeByMagic(buf) || inferMimeByExt(absPath) || null;
  if (!mime) {
    throw new Error(`[${kind}] 无法识别媒体类型: ${absPath}`);
  }
  return {
    base64: buf.toString('base64'),
    mime,
    size: buf.length,
    label: fileLabel(absPath),
  };
}

function parseDataUri(uri) {
  const commaIdx = uri.indexOf(',');
  if (commaIdx === -1 || !/^data:/i.test(uri)) {
    throw new Error('无法解析 data URI');
  }
  const meta = uri.slice(5, commaIdx);
  const rawPayload = uri.slice(commaIdx + 1);
  const parts = meta.split(';').map((s) => s.trim()).filter(Boolean);
  const isBase64 = parts.some((p) => p.toLowerCase() === 'base64');
  const mime = (parts[0] && !parts[0].includes('=') && parts[0].toLowerCase() !== 'base64')
    ? parts[0].toLowerCase()
    : 'application/octet-stream';
  const base64 = isBase64
    ? rawPayload.replace(/\s+/g, '')
    : Buffer.from(decodeURIComponent(rawPayload), 'binary').toString('base64');
  const size = Math.floor((base64.length * 3) / 4);
  return { mime, base64, size };
}

/**
 * 归一化 images：返回 [{ url, detail, label }]
 * - HTTP(S) URL 直接透传（不下载）
 * - 本地路径 / file:// -> data URI
 * - data: URI 校验后直接透传
 */
export async function resolveImages(images, detailDefault = 'auto', cwd = process.cwd()) {
  const maxBytes = getMaxMediaBytes();
  const detail = normalizeImageDetail(detailDefault);
  const out = [];
  for (const item of images || []) {
    const src = String(item || '').trim();
    if (!src) continue;
    if (/^https?:\/\//i.test(src)) {
      out.push({ url: src, detail, label: src.slice(0, 80) });
      continue;
    }
    if (/^data:/i.test(src)) {
      const { mime, size } = parseDataUri(src);
      if (!mime.startsWith('image/')) {
        throw new Error(`[image] 只接受图片 data URI，收到 ${mime}`);
      }
      if (size > maxBytes) {
        throw new Error(
          `[image] data URI 过大 (${(size / 1048576).toFixed(1)}MB > ${Math.round(maxBytes / 1048576)}MB 上限)`
        );
      }
      out.push({ url: src, detail, label: `data-uri(${mime})` });
      continue;
    }
    const absPath = normalizeLocalPath(src, cwd);
    const { base64, mime, label } = await readLocalFile(absPath, 'image', maxBytes);
    if (!mime.startsWith('image/')) {
      throw new Error(`[image] 不支持的图片类型 ${mime}: ${absPath}`);
    }
    out.push({ url: `data:${mime};base64,${base64}`, detail, label });
  }
  return out;
}

/**
 * 归一化 audio：返回 [{ base64, format, label }]
 * - 仅支持本地路径（含 file://）或 data:audio/... URI
 * - 仅支持 wav / mp3（OpenAI input_audio 规范）
 */
export async function resolveAudios(audios, cwd = process.cwd()) {
  const maxBytes = getMaxMediaBytes();
  const out = [];
  for (const item of audios || []) {
    const src = String(item || '').trim();
    if (!src) continue;
    if (/^https?:\/\//i.test(src)) {
      throw new Error(
        `[audio] 不支持音频 URL（OpenAI input_audio 仅接受 base64），请先下载到本地再传路径: ${src}`
      );
    }
    if (/^data:/i.test(src)) {
      const { mime, base64, size } = parseDataUri(src);
      if (size > maxBytes) {
        throw new Error(
          `[audio] data URI 过大 (${(size / 1048576).toFixed(1)}MB > ${Math.round(maxBytes / 1048576)}MB 上限)`
        );
      }
      const format = AUDIO_FORMAT[mime];
      if (!format) {
        throw new Error(`[audio] 仅支持 wav/mp3，收到 ${mime}`);
      }
      out.push({ base64, format, label: `data-uri(${format})` });
      continue;
    }
    const absPath = normalizeLocalPath(src, cwd);
    const { base64, mime, label } = await readLocalFile(absPath, 'audio', maxBytes);
    const format = AUDIO_FORMAT[mime];
    if (!format) {
      throw new Error(`[audio] 仅支持 wav/mp3，收到 ${mime}: ${absPath}`);
    }
    out.push({ base64, format, label });
  }
  return out;
}

function defaultMultimodalPrompt(images, audios) {
  if (images.length && audios.length) return '请结合图片和音频内容进行分析。';
  if (images.length) return images.length === 1 ? '请描述这张图片。' : '请依次描述这些图片。';
  return '请转写并描述这段音频的内容。';
}

export function buildUserMessageContent({ prompt, images = [], audios = [] }) {
  const hasMedia = images.length > 0 || audios.length > 0;
  if (!hasMedia) return (prompt || '').trim();

  const parts = [];
  const text = (prompt || '').trim() || defaultMultimodalPrompt(images, audios);
  parts.push({ type: 'text', text });

  for (const img of images) {
    parts.push({
      type: 'image_url',
      image_url: {
        url: img.url,
        detail: img.detail || 'auto',
      },
    });
  }

  for (const aud of audios) {
    parts.push({
      type: 'input_audio',
      input_audio: {
        data: aud.base64,
        format: aud.format,
      },
    });
  }

  return parts;
}

export function summarizeForHistory({ prompt, images = [], audios = [] }) {
  const segs = [];
  if (prompt && prompt.trim()) {
    segs.push(prompt.trim());
  }

  const notes = [];
  if (images.length) {
    const names = images.slice(0, 5).map((i) => i.label).join(', ');
    const suffix = images.length > 5 ? ` 等共 ${images.length} 张` : '';
    notes.push(`[附带 ${images.length} 张图片: ${names}${suffix}]`);
  }
  if (audios.length) {
    const names = audios.slice(0, 5).map((a) => a.label).join(', ');
    const suffix = audios.length > 5 ? ` 等共 ${audios.length} 个` : '';
    notes.push(`[附带 ${audios.length} 个音频: ${names}${suffix}]`);
  }
  if (notes.length) {
    segs.push(notes.join(' '));
  }
  return segs.join('\n\n') || '[多模态消息]';
}

export function isMultimodalRejection(status, errText) {
  if (status !== 400 && status !== 422 && status !== 415) return false;
  const low = String(errText || '').toLowerCase();
  if (low.includes('reasoning_effort')) return false;
  return /image|vision|multimodal|input_audio|content[_\s-]?type|unsupported|not support|invalid.*content|unsupported_value|must be a string/.test(
    low
  );
}
