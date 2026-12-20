import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server as SocketIOServer } from 'socket.io';
import Busboy from 'busboy';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Exported Helpers (also used by E2E tests)
// ---------------------------------------------------------------------------

const VIDEO_EXT_REGEX = /\.(mp4|m4v|mov|webm|mkv|avi|ogv|ogg|ts|m2ts|flv|wmv|3gp|mpeg|mpg)$/i;
const ALLOWED_VIDEO_EXTS = new Set([
  '.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.ogv', '.ogg',
  '.ts', '.m2ts', '.flv', '.wmv', '.3gp', '.mpeg', '.mpg',
]);
const USER_COLORS = ['#111111', '#555555'];

/**
 * Bounded LRU shared part cache (strict RAM ceiling, in-flight deduplication).
 * Safe on 512 MB free containers even when streaming 20+ GB movies.
 */
class PartCache {
  constructor(maxParts = 16) {
    this.maxParts = Math.max(1, maxParts);
    this.cache = new Map(); // key -> Buffer
    this.inFlight = new Map(); // key -> Promise<Buffer>
  }

  get(key) {
    if (!this.cache.has(key)) return null;
    const val = this.cache.get(key);
    // Refresh LRU position
    this.cache.delete(key);
    this.cache.set(key, val);
    return val;
  }

  set(key, buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return;
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, buffer);
    while (this.cache.size > this.maxParts) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
    }
  }

  async getOrFetch(key, fetcher) {
    const cached = this.get(key);
    if (cached) return cached;
    if (this.inFlight.has(key)) return this.inFlight.get(key);

    const promise = (async () => {
      try {
        const buf = await fetcher();
        if (buf && buf.length > 0) this.set(key, buf);
        return buf;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }

  prefetch(key, fetcher) {
    if (this.cache.has(key) || this.inFlight.has(key)) return;
    this.getOrFetch(key, fetcher).catch(() => {});
  }
}

/**
 * Extract a Google Drive file ID from common URL formats or a raw ID.
 */
export function extractDriveFileId(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Reject folder links
  if (/\/folders\//i.test(trimmed) || /embeddedfolderview/i.test(trimmed)) {
    return null;
  }

  // Raw Drive ID
  if (/^[a-zA-Z0-9_-]{20,60}$/.test(trimmed)) {
    return trimmed;
  }

  // /file/d/<id> or /d/<id>
  const pathMatch = trimmed.match(/\/(?:file\/)?d\/([a-zA-Z0-9_-]{15,80})/);
  if (pathMatch) {
    return pathMatch[1];
  }

  // ?id=<id> or &id=<id>
  try {
    const parsed = new URL(trimmed);
    const idParam = parsed.searchParams.get('id');
    if (idParam && /^[a-zA-Z0-9_-]{15,80}$/.test(idParam)) {
      return idParam;
    }
  } catch {
    const queryMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]{15,80})/);
    if (queryMatch) return queryMatch[1];
  }

  return null;
}

/**
 * Extract a Google Drive folder ID from folder sharing links.
 * Supports:
 *   - https://drive.google.com/drive/folders/<ID>?usp=sharing
 *   - https://drive.google.com/drive/u/0/folders/<ID>
 *   - https://drive.google.com/embeddedfolderview?id=<ID>#list
 */
export function extractDriveFolderId(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const folderMatch = trimmed.match(/\/drive\/(?:u\/\d+\/)?folders\/([a-zA-Z0-9_-]{15,80})/);
  if (folderMatch) {
    return folderMatch[1];
  }

  const embedMatch = trimmed.match(/embeddedfolderview\?[^#]*\bid=([a-zA-Z0-9_-]{15,80})/i);
  if (embedMatch) {
    return embedMatch[1];
  }

  return null;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16)));
}

/**
 * Parse Google Drive embeddedfolderview HTML (and fallback /drive/folders/ HTML)
 * into a list of files: [{ id, name, isVideo }], sorted with videos first and natural numeric order.
 */
export function parseDriveFolderHtml(html) {
  const text = String(html || '');
  const seen = new Set();
  const files = [];

  // 1. Primary format: embeddedfolderview entries
  //    <div class="flip-entry" id="entry-<ID>" ...> ... <div class="flip-entry-title">Name.mp4</div>
  const entryRegex = /id=["']entry-([a-zA-Z0-9_-]{15,80})["'][^>]*>([\s\S]*?)(?=<div[^>]+id=["']entry-|id=["']flip-entries-end["']|<\/body>|$)/gi;
  let match;
  while ((match = entryRegex.exec(text)) !== null) {
    const id = match[1];
    const block = match[2];
    if (seen.has(id)) continue;

    // Skip subfolders (links pointing to /drive/folders/ or containing folder icon/label)
    if (/\/drive\/(?:u\/\d+\/)?folders\//i.test(block) || /folder_open|aria-label=["'][^"']*folder|dossier/i.test(block)) {
      continue;
    }

    const titleMatch = block.match(/class=["'][^"']*flip-entry-title[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)
      || block.match(/title=["']([^"']+)["']/i);

    let name = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : '';
    if (!name) continue;

    seen.add(id);
    files.push({
      id,
      name,
      isVideo: VIDEO_EXT_REGEX.test(name),
    });
  }

  // 2. Fallback format: standard /drive/folders/<ID> HTML script payloads
  if (files.length === 0) {
    const jsonLikeRegex = /\["([a-zA-Z0-9_-]{20,60})",\s*"([^"]+\.(?:mp4|m4v|mov|webm|mkv))"/gi;
    while ((match = jsonLikeRegex.exec(text)) !== null) {
      const id = match[1];
      const name = decodeHtmlEntities(match[2].replace(/\\u0026/g, '&').replace(/\\"/g, '"'));
      if (seen.has(id)) continue;
      seen.add(id);
      files.push({
        id,
        name,
        isVideo: VIDEO_EXT_REGEX.test(name),
      });
    }
  }

  if (files.length === 0) {
    const dataIdRegex = /data-id=["']([a-zA-Z0-9_-]{20,60})["'][\s\S]{0,600}?data-tooltip=["']([^"']+\.(?:mp4|m4v|mov|webm|mkv))["']/gi;
    while ((match = dataIdRegex.exec(text)) !== null) {
      const id = match[1];
      const name = decodeHtmlEntities(match[2]);
      if (seen.has(id)) continue;
      seen.add(id);
      files.push({
        id,
        name,
        isVideo: VIDEO_EXT_REGEX.test(name),
      });
    }
  }

  // Sort: videos first, then natural numeric alphabetical order
  files.sort((a, b) => {
    if (a.isVideo !== b.isVideo) return a.isVideo ? -1 : 1;
    return a.name.localeCompare(b.name, 'fr', { numeric: true, sensitivity: 'base' });
  });

  return files;
}

function extractFolderTitleFromHtml(html) {
  const m = String(html || '').match(/<title>([\s\S]*?)<\/title>/i);
  if (!m) return null;
  const raw = decodeHtmlEntities(m[1].replace(/<[^>]+>/g, '').trim())
    .replace(/\s*-\s*Google\s*Drive$/i, '')
    .trim();
  return raw || null;
}

/**
 * Convert SRT subtitle content into valid WebVTT content.
 */
export function convertSrtToVtt(srtText) {
  const cleaned = String(srtText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  if (cleaned.trimStart().startsWith('WEBVTT')) {
    return cleaned;
  }

  const converted = cleaned.replace(
    /(\d{2}:\d{2}:\d{2}),(\d{3})(\s*-->\s*)(\d{2}:\d{2}:\d{2}),(\d{3})/g,
    '$1.$2$3$4.$5'
  );

  return `WEBVTT\n\n${converted.trim()}\n`;
}

function normalizeExternalVideoUrl(rawUrl) {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Seuls les liens HTTP/HTTPS sont acceptés.');
  }

  if (parsed.hostname.includes('dropbox.com')) {
    if (parsed.searchParams.get('dl') === '0') {
      parsed.searchParams.delete('dl');
      parsed.searchParams.set('raw', '1');
    } else if (!parsed.searchParams.has('raw') && !parsed.searchParams.has('dl')) {
      parsed.searchParams.set('raw', '1');
    }
  }

  return parsed.toString();
}

function parseFilenameFromDisposition(disposition) {
  if (!disposition) return null;
  const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      return utf8Match[1].trim();
    }
  }
  const simpleMatch = disposition.match(/filename\s*=\s*"?([^";]+)"?/i);
  if (simpleMatch) return simpleMatch[1].trim();
  return null;
}

function getMimeByExtension(ext) {
  const map = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo',
    '.ogv': 'video/ogg',
    '.ogg': 'video/ogg',
    '.ts': 'video/mp2t',
    '.m2ts': 'video/mp2t',
    '.flv': 'video/x-flv',
    '.wmv': 'video/x-ms-wmv',
    '.3gp': 'video/3gpp',
    '.mpeg': 'video/mpeg',
    '.mpg': 'video/mpeg',
  };
  return map[String(ext || '').toLowerCase()] || 'video/mp4';
}

function createSafeId(prefix = 'm') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

function parseCookies(req) {
  const header = req.headers?.cookie;
  const result = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

function extractSetCookies(response) {
  if (typeof response.headers.getSetCookie === 'function') {
    return response.headers.getSetCookie();
  }
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

function mergeCookies(jar, setCookieHeaders) {
  for (const header of setCookieHeaders) {
    const firstPart = header.split(';')[0];
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx === -1) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const value = firstPart.slice(eqIdx + 1).trim();
    if (name) jar.set(name, value);
  }
}

function serializeCookieJar(jar) {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function parseDriveConfirmForm(html, baseUrl) {
  const formMatch = html.match(/<form[^>]*id=["']download-form["'][^>]*action=["']([^"']+)["'][^>]*>([\s\S]*?)<\/form>/i)
    || html.match(/<form[^>]*action=["']([^"']*(?:download|drive\.usercontent\.google\.com)[^"']*)["'][^>]*>([\s\S]*?)<\/form>/i);

  if (!formMatch) return null;

  const actionRaw = decodeHtmlEntities(formMatch[1]);
  const formBody = formMatch[2];
  let actionUrl;
  try {
    actionUrl = new URL(actionRaw, baseUrl);
  } catch {
    return null;
  }

  const inputRegex = /<input[^>]*type=["']hidden["'][^>]*>/gi;
  let match;
  while ((match = inputRegex.exec(formBody)) !== null) {
    const tag = match[0];
    const nameMatch = tag.match(/name=["']([^"']+)["']/i);
    const valMatch = tag.match(/value=["']([^"']*)["']/i);
    if (nameMatch) {
      actionUrl.searchParams.set(
        decodeHtmlEntities(nameMatch[1]),
        decodeHtmlEntities(valMatch ? valMatch[1] : '')
      );
    }
  }

  return actionUrl.toString();
}

function getLanAddresses() {
  const nets = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const isIPv4 = net.family === 'IPv4' || net.family === 4;
      if (isIPv4 && !net.internal) {
        addresses.push(net.address);
      }
    }
  }
  return addresses;
}

const FETCH_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * List files inside a public Google Drive folder (uses Drive v3 API if apiKey provided,
 * otherwise scrapes embeddedfolderview HTML with fallback to /drive/folders/).
 */
export async function listDriveFolderFiles(folderId, apiKey = '') {
  if (!folderId || !/^[a-zA-Z0-9_-]{15,80}$/.test(folderId)) {
    const err = new Error('Identifiant de dossier Google Drive invalide.');
    err.statusCode = 400;
    throw err;
  }

  // 1. Official API key mode
  if (apiKey) {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType,size)&pageSize=200&key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url, { headers: { 'User-Agent': FETCH_USER_AGENT } });
    if (!resp.ok) {
      const err = new Error(`Google Drive API a retourné HTTP ${resp.status}.`);
      err.statusCode = resp.status === 403 ? 403 : 502;
      throw err;
    }
    const data = await resp.json();
    const files = (data.files || [])
      .filter((f) => f.mimeType !== 'application/vnd.google-apps.folder')
      .map((f) => ({
        id: f.id,
        name: f.name,
        size: f.size ? Number(f.size) : null,
        isVideo: Boolean((f.mimeType && f.mimeType.startsWith('video/')) || VIDEO_EXT_REGEX.test(f.name)),
      }))
      .sort((a, b) => {
        if (a.isVideo !== b.isVideo) return a.isVideo ? -1 : 1;
        return a.name.localeCompare(b.name, 'fr', { numeric: true, sensitivity: 'base' });
      });

    return { files, folderTitle: 'Dossier Google Drive' };
  }

  // 2. Public embeddedfolderview mode
  const embedUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;
  const resp = await fetch(embedUrl, {
    headers: { 'User-Agent': FETCH_USER_AGENT },
    redirect: 'follow',
  });

  if (resp.status === 401 || resp.status === 403) {
    const err = new Error(
      "Ce dossier Google Drive est privé. Passez le partage sur « Tous les utilisateurs disposant du lien » (Lecteur)."
    );
    err.statusCode = 403;
    throw err;
  }

  const html = await resp.text();
  if (/accounts\.google\.com|ServiceLogin/i.test(resp.url || '') || /you need access|request access|demander l'accès/i.test(html)) {
    const err = new Error(
      "Ce dossier Google Drive est privé. Passez le partage sur « Tous les utilisateurs disposant du lien » (Lecteur)."
    );
    err.statusCode = 403;
    throw err;
  }

  let files = parseDriveFolderHtml(html);
  let folderTitle = extractFolderTitleFromHtml(html);

  // 3. Fallback to standard folder view if embedded view returned nothing
  if (files.length === 0) {
    const fallbackUrl = `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
    const fbResp = await fetch(fallbackUrl, {
      headers: { 'User-Agent': FETCH_USER_AGENT },
      redirect: 'follow',
    });
    const fbHtml = await fbResp.text();
    if (/accounts\.google\.com|ServiceLogin/i.test(fbResp.url || '') || /you need access|request access|demander l'accès/i.test(fbHtml)) {
      const err = new Error(
        "Ce dossier Google Drive est privé. Passez le partage sur « Tous les utilisateurs disposant du lien » (Lecteur)."
      );
      err.statusCode = 403;
      throw err;
    }
    files = parseDriveFolderHtml(fbHtml);
    if (!folderTitle) folderTitle = extractFolderTitleFromHtml(fbHtml);
  }

  return {
    files,
    folderTitle: folderTitle || `Dossier Drive (${folderId.slice(0, 6)})`,
  };
}

// ---------------------------------------------------------------------------
// App Factory
// ---------------------------------------------------------------------------

export function createCineDuoApp(options = {}) {
  const PORT = Number(options.port ?? process.env.PORT ?? 3000);
  const MAX_ROOMS = Number(options.maxRooms ?? process.env.MAX_ROOMS ?? 10);
  const MAX_USERS_SPECIAL_ROOM = 2;

  const ENABLE_SPECIAL_ROOM =
    String(options.enableSpecialRoom ?? process.env.ENABLE_SPECIAL_ROOM ?? 'false').trim().toLowerCase() === 'true';
  const SPECIAL_ROOM_CODE = String(options.specialRoomCode ?? process.env.SPECIAL_ROOM_CODE ?? '69').trim();
  const SPECIAL_ROOM_NAME = String(
    options.specialRoomName ?? process.env.SPECIAL_ROOM_NAME ?? 'Le cinéma de Hadi et Ayat'
  ).trim();
  const SPECIAL_ROOM_PASSWORD = String(
    options.specialRoomPassword ?? process.env.SPECIAL_ROOM_PASSWORD ?? 'miam'
  ).trim();

  const SESSION_SECRET = String(
    options.sessionSecret ?? process.env.SESSION_SECRET ?? crypto.randomBytes(32).toString('hex')
  );
  const MAX_UPLOAD_GB = Number(options.maxUploadGb ?? process.env.MAX_UPLOAD_GB ?? 50);
  const MAX_UPLOAD_BYTES = Math.max(1, MAX_UPLOAD_GB) * 1024 * 1024 * 1024;
  const PART_SIZE = 4 * 1024 * 1024; // 4 MB aligned parts
  const STREAM_CHUNK_BYTES = Number(options.streamChunkBytes ?? process.env.STREAM_CHUNK_BYTES ?? PART_SIZE);
  const partCache = new PartCache(16); // max 16 * 4 MB = 64 MB RAM ceiling
  const UPLOAD_DIR = path.resolve(options.uploadDir ?? process.env.UPLOAD_DIR ?? path.join(__dirname, 'uploads'));
  const SUBTITLES_DIR = path.join(UPLOAD_DIR, 'subtitles');
  const ROOMS_FILE = path.join(UPLOAD_DIR, 'rooms.json');
  const GOOGLE_DRIVE_API_KEY = String(options.googleDriveApiKey ?? process.env.GOOGLE_DRIVE_API_KEY ?? '').trim();
  const DISCONNECT_GRACE_MS = Number(options.disconnectGraceMs ?? 8000);

  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.mkdirSync(SUBTITLES_DIR, { recursive: true });

  // -------------------------------------------------------------------------
  // Multi-Room State & Persistence
  // -------------------------------------------------------------------------
  const rooms = new Map(); // lowercase code -> room object

  function makePlaybackState(mediaId = null) {
    return {
      mediaId,
      isPlaying: false,
      waitingForAllReady: false,
      preloadMode: '1min',
      requiredPreloadPct: 100,
      preloadStartedAt: null,
      position: 0,
      updatedAt: Date.now(),
      playbackRate: 1,
      updatedBy: null,
      version: 1,
      autoPauseOnBuffer: true,
    };
  }

  function makeRoomObject({ code, name, isSpecial = false, hasPassword = false, createdAt = Date.now(), library = [], driveFolders = [], activeMediaId = null }) {
    const cleanLibrary = Array.isArray(library)
      ? library.filter((item) => {
          if (!item || !item.id || !item.type) return false;
          if (item.type === 'local') {
            if (!item.filename) return false;
            return fs.existsSync(path.join(UPLOAD_DIR, path.basename(item.filename)));
          }
          return true;
        })
      : [];

    const initialMediaId = activeMediaId && cleanLibrary.some((m) => m.id === activeMediaId)
      ? activeMediaId
      : (cleanLibrary.length > 0 ? cleanLibrary[cleanLibrary.length - 1].id : null);

    return {
      code: String(code).trim(),
      name: String(name).trim(),
      isSpecial: Boolean(isSpecial),
      hasPassword: Boolean(hasPassword),
      createdAt: Number(createdAt) || Date.now(),
      users: new Map(), // clientId -> user
      library: cleanLibrary,
      driveFolders: Array.isArray(driveFolders) ? driveFolders : [],
      chatHistory: [],
      playbackState: makePlaybackState(initialMediaId),
    };
  }

  function saveRooms() {
    try {
      const payload = Array.from(rooms.values()).map((room) => ({
        code: room.code,
        name: room.name,
        isSpecial: room.isSpecial,
        hasPassword: room.hasPassword,
        createdAt: room.createdAt,
        library: room.library,
        driveFolders: room.driveFolders,
        activeMediaId: room.playbackState.mediaId,
      }));
      const tmp = `${ROOMS_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, ROOMS_FILE);
    } catch (err) {
      console.error('[rooms] Failed to save rooms.json:', err.message);
    }
  }

  function loadRooms() {
    if (fs.existsSync(ROOMS_FILE)) {
      try {
        const raw = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
        if (Array.isArray(raw)) {
          for (const entry of raw) {
            if (!entry || !entry.code || !entry.name) continue;
            const key = String(entry.code).trim().toLowerCase();
            if (entry.isSpecial || key === SPECIAL_ROOM_CODE.toLowerCase()) {
              if (!ENABLE_SPECIAL_ROOM) continue;
              rooms.set(
                key,
                makeRoomObject({
                  code: SPECIAL_ROOM_CODE,
                  name: SPECIAL_ROOM_NAME,
                  isSpecial: true,
                  hasPassword: true,
                  createdAt: entry.createdAt || 0,
                  library: entry.library,
                  driveFolders: entry.driveFolders,
                  activeMediaId: entry.activeMediaId,
                })
              );
            } else if (rooms.size < MAX_ROOMS) {
              rooms.set(
                key,
                makeRoomObject({
                  code: String(entry.code).trim(),
                  name: String(entry.name).trim(),
                  isSpecial: false,
                  hasPassword: false,
                  createdAt: entry.createdAt,
                  library: entry.library,
                  driveFolders: entry.driveFolders,
                  activeMediaId: entry.activeMediaId,
                })
              );
            }
          }
        }
      } catch (err) {
        console.error('[rooms] Failed to load rooms.json:', err.message);
      }
    }

    // Only create/keep special room 69 when ENABLE_SPECIAL_ROOM is true
    if (ENABLE_SPECIAL_ROOM) {
      const specialKey = SPECIAL_ROOM_CODE.toLowerCase();
      if (!rooms.has(specialKey)) {
        rooms.set(
          specialKey,
          makeRoomObject({
            code: SPECIAL_ROOM_CODE,
            name: SPECIAL_ROOM_NAME,
            isSpecial: true,
            hasPassword: true,
            createdAt: 0,
          })
        );
        saveRooms();
      } else {
        const sp = rooms.get(specialKey);
        sp.code = SPECIAL_ROOM_CODE;
        sp.name = SPECIAL_ROOM_NAME;
        sp.isSpecial = true;
        sp.hasPassword = true;
      }
    }
  }

  loadRooms();

  function getRoomByCode(code) {
    if (!code || typeof code !== 'string') return null;
    return rooms.get(code.trim().toLowerCase()) || null;
  }

  function getActiveMedia(room) {
    if (!room || !room.playbackState.mediaId) return null;
    return room.library.find((item) => item.id === room.playbackState.mediaId) || null;
  }

  function getStorageUsedBytes(room) {
    let total = 0;
    for (const item of room.library) {
      if (item.type === 'local' && item.filename) {
        try {
          total += fs.statSync(path.join(UPLOAD_DIR, path.basename(item.filename))).size;
        } catch {
          // ignore missing
        }
      }
    }
    return total;
  }

  function getClientLibraryItem(item) {
    if (!item) return null;
    let streamUrl = '';
    if (item.type === 'local') {
      streamUrl = `/api/stream/local/${encodeURIComponent(item.id)}`;
    } else if (item.type === 'drive') {
      streamUrl = `/api/stream/drive/${encodeURIComponent(item.driveId)}`;
    } else if (item.type === 'url') {
      streamUrl = item.proxy ? `/api/stream/url/${encodeURIComponent(item.id)}` : item.url;
    }

    return {
      id: item.id,
      type: item.type,
      title: item.title,
      driveId: item.driveId || null,
      size: item.size || null,
      mimeType: item.mimeType || 'video/mp4',
      addedBy: item.addedBy || 'Membre',
      addedAt: item.addedAt,
      proxy: Boolean(item.proxy),
      hasSubtitle: Boolean(item.subtitlePath && fs.existsSync(path.join(SUBTITLES_DIR, path.basename(item.subtitlePath)))),
      subtitleLabel: item.subtitleLabel || 'Français',
      streamUrl,
    };
  }

  function getClientLibrary(room) {
    return room.library.map(getClientLibraryItem);
  }

  function serializeRoomSummary(room) {
    const active = getActiveMedia(room);
    return {
      code: room.code,
      name: room.name,
      isSpecial: room.isSpecial,
      hasPassword: room.hasPassword,
      occupied: room.users.size,
      maxUsers: room.isSpecial ? MAX_USERS_SPECIAL_ROOM : null,
      hasMedia: Boolean(active),
      activeTitle: active ? active.title : null,
      activeType: active ? active.type : null,
      isPlaying: Boolean(active && room.playbackState.isPlaying),
      waitingForAllReady: Boolean(active && room.playbackState.waitingForAllReady),
      currentPosition: active ? Math.floor(getComputedPosition(room)) : 0,
      mediaCount: room.library.length,
    };
  }

  function listRoomSummaries() {
    return Array.from(rooms.values())
      .sort((a, b) => {
        if (a.isSpecial !== b.isSpecial) return a.isSpecial ? -1 : 1;
        return a.createdAt - b.createdAt;
      })
      .map(serializeRoomSummary);
  }

  function generateUniqueRoomCode() {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const candidate = String(10 + crypto.randomInt(0, 990));
      if (candidate.toLowerCase() === SPECIAL_ROOM_CODE.toLowerCase()) continue;
      if (!rooms.has(candidate.toLowerCase())) return candidate;
    }
    return String(1000 + crypto.randomInt(0, 8999));
  }

  function getComputedPosition(room) {
    const ps = room.playbackState;
    if (!ps.isPlaying) return ps.position;
    const elapsedSec = Math.max(0, (Date.now() - ps.updatedAt) / 1000);
    return ps.position + elapsedSec * ps.playbackRate;
  }

  function serializeUsers(room) {
    return Array.from(room.users.values()).map((u) => ({
      clientId: u.clientId,
      name: u.name,
      color: u.color,
      connected: u.connected,
      buffering: u.buffering,
      latencyMs: u.latencyMs,
      readyMediaId: u.readyMediaId || null,
      preloadPct: Number(u.preloadPct) || 0,
      loadedBytes: Number(u.loadedBytes) || 0,
      totalBytes: Number(u.totalBytes) || 0,
      speedBps: Number(u.speedBps) || 0,
      etaSec: typeof u.etaSec === 'number' && Number.isFinite(u.etaSec) ? u.etaSec : null,
      isReady: Boolean(u.isReady),
    }));
  }

  function capOpenEndedRange(rangeHeader) {
    if (!rangeHeader) return rangeHeader;
    const match = String(rangeHeader).match(/^bytes=(\d+)-$/);
    if (!match) return rangeHeader;
    const start = Number(match[1]);
    if (!Number.isFinite(start) || start < 0) return rangeHeader;
    return `bytes=${start}-${start + STREAM_CHUNK_BYTES - 1}`;
  }

  function pickUserColor(room, clientId) {
    const used = new Set();
    for (const [id, u] of room.users.entries()) {
      if (id !== clientId) used.add(u.color);
    }
    for (const c of USER_COLORS) {
      if (!used.has(c)) return c;
    }
    return USER_COLORS[0];
  }

  // -------------------------------------------------------------------------
  // Token Signing & Verification
  // -------------------------------------------------------------------------
  function signToken(payload) {
    const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
    return `${data}.${sig}`;
  }

  function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [data, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length) return null;
    if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
      if (!parsed || !parsed.clientId || !parsed.name || !parsed.roomCode) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function extractTokenFromReq(req) {
    const authHeader = req.headers?.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    if (req.query?.token && typeof req.query.token === 'string') {
      return req.query.token;
    }
    const cookies = parseCookies(req);
    if (cookies.cineduo_token) {
      return cookies.cineduo_token;
    }
    return null;
  }

  function requireAuth(req, res, next) {
    const token = extractTokenFromReq(req);
    const payload = verifyToken(token);
    if (!payload) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Connexion requise.' });
    }
    const room = getRoomByCode(payload.roomCode);
    if (!room) {
      return res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Salle introuvable.' });
    }
    req.user = payload;
    req.room = room;
    next();
  }

  // -------------------------------------------------------------------------
  // Google Drive Proxy Cache & Resolver
  // -------------------------------------------------------------------------
  const driveCache = new Map(); // driveId -> { url, cookieHeader, contentLength, contentType, expiresAt }
  const DRIVE_CACHE_TTL_MS = 30 * 60 * 1000;

  async function fetchDriveWithRedirects(initialUrl, { rangeHeader, cookieJar, signal, maxRedirects = 6 }) {
    let currentUrl = initialUrl;
    let redirects = 0;

    while (redirects <= maxRedirects) {
      const headers = { 'User-Agent': FETCH_USER_AGENT };
      if (rangeHeader) headers['Range'] = rangeHeader;
      const cookieHeader = serializeCookieJar(cookieJar);
      if (cookieHeader) headers['Cookie'] = cookieHeader;

      const resp = await fetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal,
      });

      mergeCookies(cookieJar, extractSetCookies(resp));

      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location');
        if (!location) return { resp, finalUrl: currentUrl };
        try {
          await resp.body?.cancel();
        } catch {
          // ignore
        }
        currentUrl = new URL(location, currentUrl).toString();
        redirects += 1;
        continue;
      }

      return { resp, finalUrl: currentUrl };
    }

    throw new Error('Trop de redirections Google Drive.');
  }

  async function openDriveStream(driveId, rangeHeader, signal) {
    if (GOOGLE_DRIVE_API_KEY) {
      const apiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        driveId
      )}?alt=media&key=${encodeURIComponent(GOOGLE_DRIVE_API_KEY)}`;
      const headers = { 'User-Agent': FETCH_USER_AGENT };
      if (rangeHeader) headers['Range'] = rangeHeader;
      return fetch(apiUrl, { method: 'GET', headers, signal });
    }

    const cached = driveCache.get(driveId);
    if (cached && cached.expiresAt > Date.now()) {
      const headers = { 'User-Agent': FETCH_USER_AGENT };
      if (rangeHeader) headers['Range'] = rangeHeader;
      if (cached.cookieHeader) headers['Cookie'] = cached.cookieHeader;
      const resp = await fetch(cached.url, { method: 'GET', headers, redirect: 'follow', signal });
      const contentType = resp.headers.get('content-type') || '';
      if ((resp.status === 200 || resp.status === 206) && !contentType.includes('text/html')) {
        return resp;
      }
      try {
        await resp.body?.cancel();
      } catch {
        // ignore
      }
      driveCache.delete(driveId);
    }

    const cookieJar = new Map();
    const startUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
      driveId
    )}&export=download&confirm=t`;

    let { resp, finalUrl } = await fetchDriveWithRedirects(startUrl, {
      rangeHeader,
      cookieJar,
      signal,
    });

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();

    if (contentType.includes('text/html')) {
      const html = await resp.text();

      if (/accounts\.google\.com|ServiceLogin/i.test(finalUrl) || /you need access|request access|demander l'accès/i.test(html)) {
        const err = new Error(
          "Ce fichier Google Drive est privé. Passez le partage sur « Tous les utilisateurs disposant du lien » (Lecteur)."
        );
        err.statusCode = 403;
        throw err;
      }

      if (/quota exceeded|too many users have viewed or downloaded|quota de téléchargement/i.test(html)) {
        const err = new Error(
          "Le quota de téléchargement Google Drive pour ce fichier est temporairement dépassé."
        );
        err.statusCode = 429;
        throw err;
      }

      const confirmUrl = parseDriveConfirmForm(html, finalUrl);
      if (confirmUrl) {
        const confirmed = await fetchDriveWithRedirects(confirmUrl, {
          rangeHeader,
          cookieJar,
          signal,
        });
        resp = confirmed.resp;
        finalUrl = confirmed.finalUrl;

        const retryType = (resp.headers.get('content-type') || '').toLowerCase();
        if (retryType.includes('text/html')) {
          const retryHtml = await resp.text();
          if (/quota exceeded|too many users/i.test(retryHtml)) {
            const err = new Error('Le quota de téléchargement Google Drive est temporairement dépassé.');
            err.statusCode = 429;
            throw err;
          }
          const err = new Error(
            "Google Drive a renvoyé une page HTML au lieu de la vidéo. Vérifiez que le fichier est bien public."
          );
          err.statusCode = 502;
          throw err;
        }
      } else {
        const err = new Error(
          "Impossible de lire la vidéo depuis Google Drive. Vérifiez que le lien est partagé en public."
        );
        err.statusCode = 502;
        throw err;
      }
    }

    if (resp.status === 200 || resp.status === 206) {
      let totalLen = null;
      const cr = resp.headers.get('content-range');
      if (cr) {
        const m = cr.match(/\/(\d+)$/);
        if (m) totalLen = Number(m[1]);
      } else {
        const cl = resp.headers.get('content-length');
        if (cl) totalLen = Number(cl);
      }
      const rawCt = resp.headers.get('content-type') || 'video/mp4';
      driveCache.set(driveId, {
        url: finalUrl,
        cookieHeader: serializeCookieJar(cookieJar),
        contentLength: totalLen,
        contentType: rawCt.includes('octet-stream') ? 'video/mp4' : rawCt,
        expiresAt: Date.now() + DRIVE_CACHE_TTL_MS,
      });
    }

    return resp;
  }

  // -------------------------------------------------------------------------
  // Express & Socket.IO Setup
  // -------------------------------------------------------------------------
  const app = express();
  const server = http.createServer(app);
  const io = new SocketIOServer(server, {
    cors: { origin: false },
    pingInterval: 15000,
    pingTimeout: 10000,
  });

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  function roomChannel(room) {
    return room.code.toLowerCase();
  }

  function addSystemMessage(room, text) {
    const msg = {
      id: createSafeId('sys'),
      type: 'system',
      text,
      timestamp: Date.now(),
    };
    room.chatHistory.push(msg);
    if (room.chatHistory.length > 50) room.chatHistory.shift();
    io.to(roomChannel(room)).emit('chat:message', msg);
    return msg;
  }

  function broadcastLibrary(room) {
    io.to(roomChannel(room)).emit('library:update', {
      library: getClientLibrary(room),
      driveFolders: room.driveFolders,
      activeMediaId: room.playbackState.mediaId,
      storageUsedBytes: getStorageUsedBytes(room),
      maxUploadBytes: MAX_UPLOAD_BYTES,
    });
  }

  function checkAllReadyAndStart(room) {
    const ps = room.playbackState;
    if (!ps.waitingForAllReady || !ps.mediaId) return;
    const connectedUsers = Array.from(room.users.values()).filter((u) => u.connected);
    if (connectedUsers.length === 0) return;

    const requiredPct = Number(ps.requiredPreloadPct) || 100;
    const isOneMin = ps.preloadMode === '1min';
    const allReady = connectedUsers.every((u) => {
      if (u.readyMediaId !== ps.mediaId) return false;
      return isOneMin
        ? u.isReady === true
        : (u.isReady || (Number(u.preloadPct) || 0) >= requiredPct);
    });
    if (!allReady) return;

    const now = Date.now();
    ps.waitingForAllReady = false;
    ps.preloadStartedAt = null;
    ps.isPlaying = true;
    ps.position = 0;
    ps.updatedAt = now;
    ps.updatedBy = 'Salle';
    ps.version += 1;

    io.to(roomChannel(room)).emit('playback:state', {
      playbackState: { ...ps, livePosition: 0 },
      serverNow: now,
      actor: 'Salle',
      actionType: 'allReadyStart',
    });
    broadcastLobbyUpdate();
    addSystemMessage(room, 'Tout le monde est prêt — démarrage de la lecture.');
  }

  function selectMediaInternal(room, mediaId, actorName) {
    const item = room.library.find((m) => m.id === mediaId) || null;
    for (const u of room.users.values()) {
      u.readyMediaId = null;
      u.preloadPct = 0;
      u.loadedBytes = 0;
      u.totalBytes = 0;
      u.speedBps = 0;
      u.etaSec = null;
      u.isReady = false;
    }

    const now = Date.now();
    room.playbackState.mediaId = item ? item.id : null;
    room.playbackState.isPlaying = false;
    room.playbackState.waitingForAllReady = Boolean(item);
    room.playbackState.preloadStartedAt = item ? now : null;
    room.playbackState.position = 0;
    room.playbackState.updatedAt = now;
    room.playbackState.playbackRate = 1;
    room.playbackState.updatedBy = actorName || null;
    room.playbackState.version += 1;
    saveRooms();

    const clientItem = item ? getClientLibraryItem(item) : null;
    const ch = roomChannel(room);
    io.to(ch).emit('room:users', { users: serializeUsers(room) });
    io.to(ch).emit('media:changed', { activeMedia: clientItem, actor: actorName || null });
    io.to(ch).emit('playback:state', {
      playbackState: { ...room.playbackState, livePosition: 0 },
      serverNow: now,
      actor: actorName || null,
      actionType: 'mediaChanged',
    });
    broadcastLobbyUpdate();

    if (item && actorName) {
      addSystemMessage(room, `${actorName} a lancé « ${item.title} ». Chargement de la première minute pour tout le monde (et du reste en arrière-plan)…`);
    }
  }

  function broadcastLobbyUpdate() {
    io.emit('lobby:update', {
      maxRooms: MAX_ROOMS,
      count: rooms.size,
      specialRoomEnabled: ENABLE_SPECIAL_ROOM,
      rooms: listRoomSummaries(),
    });
  }

  // -------------------------------------------------------------------------
  // Public Lobby & Room Routes
  // -------------------------------------------------------------------------
  app.get('/api/status', (_req, res) => {
    const summaries = listRoomSummaries();
    res.json({
      maxRooms: MAX_ROOMS,
      roomCount: summaries.length,
      specialRoomEnabled: ENABLE_SPECIAL_ROOM,
      rooms: summaries,
    });
  });

  app.get('/api/rooms', (_req, res) => {
    const summaries = listRoomSummaries();
    res.json({
      maxRooms: MAX_ROOMS,
      count: summaries.length,
      specialRoomEnabled: ENABLE_SPECIAL_ROOM,
      rooms: summaries,
    });
  });

  app.post('/api/rooms', (req, res) => {
    if (rooms.size >= MAX_ROOMS) {
      return res.status(403).json({
        error: 'MAX_ROOMS_REACHED',
        message: `Limite de ${MAX_ROOMS} salles atteinte.`,
      });
    }

    const name = String(req.body?.name ?? '').trim().slice(0, 40);
    if (!name) {
      return res.status(400).json({
        error: 'INVALID_NAME',
        message: 'Entrez un nom pour la salle.',
      });
    }

    const rawCustomCode = String(req.body?.customCode ?? '').trim();
    let code = '';

    if (rawCustomCode) {
      if (!/^[a-zA-Z0-9_-]{1,16}$/.test(rawCustomCode)) {
        return res.status(400).json({
          error: 'INVALID_CODE',
          message: 'Code invalide (lettres, chiffres, - ou _, max 16 caractères).',
        });
      }
      if (rawCustomCode.toLowerCase() === SPECIAL_ROOM_CODE.toLowerCase() || rooms.has(rawCustomCode.toLowerCase())) {
        return res.status(409).json({
          error: 'CODE_TAKEN',
          message: 'Ce code de salle est déjà utilisé.',
        });
      }
      code = rawCustomCode;
    } else {
      code = generateUniqueRoomCode();
    }

    const room = makeRoomObject({
      code,
      name,
      isSpecial: false,
      hasPassword: false, // Passwordless for all non-special rooms
      createdAt: Date.now(),
    });

    rooms.set(code.toLowerCase(), room);
    saveRooms();
    broadcastLobbyUpdate();

    return res.status(201).json({
      ok: true,
      room: serializeRoomSummary(room),
    });
  });

  app.delete('/api/rooms/:code', (req, res) => {
    const room = getRoomByCode(req.params.code);
    if (!room) {
      return res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Salle introuvable.' });
    }
    if (room.isSpecial) {
      return res.status(403).json({
        error: 'SPECIAL_ROOM_PROTECTED',
        message: 'Cette salle spéciale ne peut pas être supprimée.',
      });
    }
    if (room.users.size > 0) {
      return res.status(409).json({
        error: 'ROOM_NOT_EMPTY',
        message: 'Impossible de supprimer une salle tant que quelqu’un est dedans.',
      });
    }

    for (const item of room.library) {
      if (item.type === 'local' && item.filename) {
        fs.rm(path.join(UPLOAD_DIR, path.basename(item.filename)), { force: true }, () => {});
      }
      if (item.subtitlePath) {
        fs.rm(path.join(SUBTITLES_DIR, path.basename(item.subtitlePath)), { force: true }, () => {});
      }
    }

    rooms.delete(room.code.toLowerCase());
    saveRooms();
    broadcastLobbyUpdate();

    return res.json({ ok: true });
  });

  app.post('/api/auth', (req, res) => {
    const roomCode = String(req.body?.roomCode ?? req.body?.code ?? '').trim();
    const password = String(req.body?.password ?? '').trim();
    const name = String(req.body?.name ?? '').trim().slice(0, 24);
    const clientId = String(req.body?.clientId ?? '').trim().slice(0, 80);

    const room = getRoomByCode(roomCode);
    if (!room) {
      return res.status(404).json({
        error: 'ROOM_NOT_FOUND',
        message: 'Salle introuvable. Vérifiez le code.',
      });
    }

    if (room.isSpecial) {
      if (!password || password !== SPECIAL_ROOM_PASSWORD) {
        return res.status(401).json({
          error: 'INVALID_PASSWORD',
          message: 'Mot de passe incorrect.',
        });
      }
    }

    if (!name) {
      return res.status(400).json({
        error: 'INVALID_NAME',
        message: 'Entrez votre prénom.',
      });
    }

    if (!clientId || !/^[a-zA-Z0-9_-]{8,80}$/.test(clientId)) {
      return res.status(400).json({
        error: 'INVALID_CLIENT',
        message: 'Identifiant appareil invalide.',
      });
    }

    if (room.isSpecial && !room.users.has(clientId) && room.users.size >= MAX_USERS_SPECIAL_ROOM) {
      return res.status(403).json({
        error: 'ROOM_FULL',
        message: 'Cette salle est complète (2/2 personnes connectées).',
      });
    }

    const token = signToken({
      clientId,
      name,
      roomCode: room.code,
      iat: Date.now(),
    });

    res.setHeader(
      'Set-Cookie',
      `cineduo_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`
    );

    return res.json({
      token,
      clientId,
      name,
      room: serializeRoomSummary(room),
    });
  });

  app.post('/api/logout', (req, res) => {
    const token = extractTokenFromReq(req);
    const payload = verifyToken(token);
    if (payload) {
      const room = getRoomByCode(payload.roomCode);
      if (room && room.users.has(payload.clientId)) {
        const existing = room.users.get(payload.clientId);
        if (existing.disconnectTimer) clearTimeout(existing.disconnectTimer);
        if (existing.socketId) {
          const sock = io.sockets.sockets.get(existing.socketId);
          if (sock) sock.disconnect(true);
        }
        room.users.delete(payload.clientId);
        io.to(roomChannel(room)).emit('room:users', { users: serializeUsers(room) });
        addSystemMessage(room, `${existing.name} a quitté la salle.`);
        broadcastLobbyUpdate();
      }
    }

    res.setHeader('Set-Cookie', 'cineduo_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    res.json({ ok: true });
  });

  // -------------------------------------------------------------------------
  // Protected Per-Room Media Library Routes
  // -------------------------------------------------------------------------
  app.get('/api/media', requireAuth, (req, res) => {
    res.json({
      library: getClientLibrary(req.room),
      driveFolders: req.room.driveFolders,
      activeMediaId: req.room.playbackState.mediaId,
      storageUsedBytes: getStorageUsedBytes(req.room),
      maxUploadBytes: MAX_UPLOAD_BYTES,
    });
  });

  app.post('/api/media/:id/select', requireAuth, (req, res) => {
    const item = req.room.library.find((m) => m.id === req.params.id);
    if (!item) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Vidéo introuvable.' });
    }
    selectMediaInternal(req.room, item.id, req.user.name);
    res.json({ ok: true, activeMedia: getClientLibraryItem(item) });
  });

  app.delete('/api/media/:id', requireAuth, (req, res) => {
    const room = req.room;
    const idx = room.library.findIndex((m) => m.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Vidéo introuvable.' });
    }
    const [removed] = room.library.splice(idx, 1);

    if (removed.type === 'local' && removed.filename) {
      fs.rm(path.join(UPLOAD_DIR, path.basename(removed.filename)), { force: true }, () => {});
    }
    if (removed.subtitlePath) {
      fs.rm(path.join(SUBTITLES_DIR, path.basename(removed.subtitlePath)), { force: true }, () => {});
    }

    if (room.playbackState.mediaId === removed.id) {
      selectMediaInternal(room, null, req.user.name);
    } else {
      saveRooms();
    }
    broadcastLibrary(room);
    addSystemMessage(room, `${req.user.name} a retiré « ${removed.title} ».`);
    res.json({ ok: true });
  });

  // -------------------------------------------------------------------------
  // Streaming Disk Upload (Zero RAM buffering)
  // -------------------------------------------------------------------------
  app.post('/api/upload', requireAuth, (req, res) => {
    const room = req.room;
    let responded = false;
    let fileReceived = false;
    let limitExceeded = false;
    let writeStream = null;
    let targetPath = null;
    let targetFilename = null;
    let originalName = 'video.mp4';
    let fileMime = 'video/mp4';
    let bytesWritten = 0;
    let customTitle = '';
    let autoSelect = true;
    const itemId = createSafeId('vid');

    const safeReply = (status, body) => {
      if (responded) return;
      responded = true;
      res.status(status).json(body);
    };

    const cleanupPartial = () => {
      if (writeStream) {
        try {
          writeStream.destroy();
        } catch {
          // ignore
        }
        writeStream = null;
      }
      if (targetPath) {
        const p = targetPath;
        targetPath = null;
        fs.rm(p, { force: true }, () => {});
      }
    };

    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        highWaterMark: 256 * 1024,
        limits: { files: 1, fileSize: MAX_UPLOAD_BYTES },
      });
    } catch {
      return safeReply(400, { error: 'INVALID_UPLOAD', message: 'Requête multipart invalide.' });
    }

    let finishPromise = null;

    busboy.on('field', (name, val) => {
      if (name === 'title') customTitle = String(val || '').trim().slice(0, 120);
      if (name === 'autoSelect') autoSelect = String(val) !== 'false';
    });

    busboy.on('file', (_fieldname, file, info) => {
      fileReceived = true;
      originalName = info.filename || 'video.mp4';
      const rawExt = path.extname(originalName).toLowerCase();
      const safeExt = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : '.mp4';
      const ext = ALLOWED_VIDEO_EXTS.has(safeExt) ? safeExt : safeExt;
      fileMime = getMimeByExtension(ext);
      targetFilename = `${itemId}${ext}`;
      targetPath = path.join(UPLOAD_DIR, targetFilename);
      writeStream = fs.createWriteStream(targetPath, { highWaterMark: 256 * 1024 });

      finishPromise = new Promise((resolve, reject) => {
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
      });

      file.on('data', (chunk) => {
        bytesWritten += chunk.length;
      });
      file.on('limit', () => {
        limitExceeded = true;
        file.unpipe(writeStream);
        file.resume();
        cleanupPartial();
      });
      file.on('error', (err) => {
        cleanupPartial();
        safeReply(500, { error: 'STREAM_ERROR', message: err.message });
      });

      file.pipe(writeStream);
    });

    busboy.on('finish', async () => {
      if (limitExceeded) {
        cleanupPartial();
        return safeReply(413, {
          error: 'FILE_TOO_LARGE',
          message: `Le fichier dépasse la limite de ${MAX_UPLOAD_GB} Go.`,
        });
      }
      if (!fileReceived || !finishPromise) {
        cleanupPartial();
        return safeReply(400, { error: 'NO_FILE', message: 'Aucun fichier vidéo reçu.' });
      }

      try {
        await finishPromise;
      } catch (err) {
        cleanupPartial();
        return safeReply(500, { error: 'WRITE_ERROR', message: `Erreur disque: ${err.message}` });
      }

      if (bytesWritten === 0) {
        cleanupPartial();
        return safeReply(400, { error: 'EMPTY_FILE', message: 'Le fichier envoyé est vide.' });
      }

      const fallbackTitle = path.basename(originalName, path.extname(originalName)) || 'Vidéo';
      const newItem = {
        id: itemId,
        type: 'local',
        title: customTitle || fallbackTitle,
        filename: targetFilename,
        size: bytesWritten,
        mimeType: fileMime,
        addedBy: req.user.name,
        addedAt: Date.now(),
      };

      room.library.push(newItem);
      saveRooms();
      broadcastLibrary(room);

      if (autoSelect) {
        selectMediaInternal(room, newItem.id, req.user.name);
      }

      return safeReply(200, { ok: true, item: getClientLibraryItem(newItem) });
    });

    busboy.on('error', (err) => {
      cleanupPartial();
      safeReply(400, { error: 'UPLOAD_ERROR', message: err.message });
    });

    req.on('aborted', () => {
      if (!responded) cleanupPartial();
    });

    req.pipe(busboy);
  });

  // -------------------------------------------------------------------------
  // Subtitle Upload & Serving (.srt / .vtt -> WebVTT)
  // -------------------------------------------------------------------------
  app.post('/api/subtitles/:mediaId', requireAuth, (req, res) => {
    const room = req.room;
    const item = room.library.find((m) => m.id === req.params.mediaId);
    if (!item) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Vidéo introuvable.' });
    }

    let responded = false;
    let fileReceived = false;
    let limitExceeded = false;
    let chunks = [];
    let origName = 'subtitles.vtt';
    let label = 'Français';

    const safeReply = (status, body) => {
      if (responded) return;
      responded = true;
      res.status(status).json(body);
    };

    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: { files: 1, fileSize: 5 * 1024 * 1024 },
      });
    } catch {
      return safeReply(400, { error: 'INVALID_UPLOAD', message: 'Requête invalide.' });
    }

    busboy.on('field', (name, val) => {
      if (name === 'label' && val) label = String(val).trim().slice(0, 32);
    });

    busboy.on('file', (_fieldname, file, info) => {
      fileReceived = true;
      origName = info.filename || 'subtitles.vtt';
      file.on('data', (chunk) => chunks.push(chunk));
      file.on('limit', () => {
        limitExceeded = true;
        chunks = [];
        file.resume();
      });
    });

    busboy.on('finish', () => {
      if (limitExceeded) {
        return safeReply(413, { error: 'SUBTITLE_TOO_LARGE', message: 'Sous-titres trop volumineux (max 5 Mo).' });
      }
      if (!fileReceived || chunks.length === 0) {
        return safeReply(400, { error: 'NO_FILE', message: 'Aucun fichier sous-titres reçu.' });
      }

      const rawText = Buffer.concat(chunks).toString('utf8');
      const ext = path.extname(origName).toLowerCase();
      const vttContent = ext === '.srt'
        ? convertSrtToVtt(rawText)
        : (rawText.replace(/^\uFEFF/, '').trimStart().startsWith('WEBVTT')
            ? rawText.replace(/^\uFEFF/, '')
            : convertSrtToVtt(rawText));

      const subFilename = `${path.basename(item.id)}.vtt`;
      fs.writeFileSync(path.join(SUBTITLES_DIR, subFilename), vttContent, 'utf8');

      item.subtitlePath = subFilename;
      item.subtitleLabel = label || 'Français';
      saveRooms();
      broadcastLibrary(room);

      if (room.playbackState.mediaId === item.id) {
        io.to(roomChannel(room)).emit('media:changed', {
          activeMedia: getClientLibraryItem(item),
          actor: req.user.name,
          subtitleOnly: true,
        });
      }

      return safeReply(200, { ok: true, item: getClientLibraryItem(item) });
    });

    busboy.on('error', (err) => {
      safeReply(400, { error: 'UPLOAD_ERROR', message: err.message });
    });

    req.pipe(busboy);
  });

  app.get('/api/subtitles/:mediaId', requireAuth, (req, res) => {
    const item = req.room.library.find((m) => m.id === req.params.mediaId);
    if (!item || !item.subtitlePath) {
      return res.status(404).end();
    }
    const subPath = path.join(SUBTITLES_DIR, path.basename(item.subtitlePath));
    if (!fs.existsSync(subPath)) {
      return res.status(404).end();
    }
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    fs.createReadStream(subPath).pipe(res);
  });

  // -------------------------------------------------------------------------
  // Google Drive: Single File, Multiple Links, or Full Folder Picker
  // -------------------------------------------------------------------------
  app.post('/api/source/drive', requireAuth, async (req, res) => {
    const room = req.room;
    const rawInput = String(req.body?.input ?? req.body?.url ?? '').trim();
    const customTitle = String(req.body?.title ?? '').trim().slice(0, 120);
    const autoSelect = req.body?.autoSelect !== false;

    if (!rawInput) {
      return res.status(400).json({
        error: 'EMPTY_INPUT',
        message: 'Collez un lien Google Drive (fichier, dossier ou plusieurs liens).',
      });
    }

    // Case 1: Google Drive Folder link -> list all files inside so user can pick MP4s
    const folderId = extractDriveFolderId(rawInput);
    if (folderId) {
      try {
        const result = await listDriveFolderFiles(folderId, GOOGLE_DRIVE_API_KEY);
        const folderEntry = {
          folderId,
          url: rawInput,
          title: customTitle || result.folderTitle,
          files: result.files,
          addedBy: req.user.name,
          updatedAt: Date.now(),
        };

        const existingIdx = room.driveFolders.findIndex((f) => f.folderId === folderId);
        if (existingIdx >= 0) {
          room.driveFolders[existingIdx] = folderEntry;
        } else {
          room.driveFolders.push(folderEntry);
        }

        saveRooms();
        broadcastLibrary(room);

        return res.json({
          ok: true,
          kind: 'folder',
          folder: folderEntry,
        });
      } catch (err) {
        return res.status(err.statusCode || 502).json({
          error: 'DRIVE_FOLDER_ERROR',
          message: err.message || 'Impossible de lire ce dossier Google Drive.',
        });
      }
    }

    // Case 2: Multiple Drive file links pasted together
    const tokens = rawInput.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    const uniqueIds = [];
    const seen = new Set();
    for (const tok of tokens) {
      const fid = extractDriveFileId(tok);
      if (fid && !seen.has(fid)) {
        seen.add(fid);
        uniqueIds.push(fid);
      }
    }

    if (uniqueIds.length > 1) {
      const addedItems = [];
      for (let i = 0; i < uniqueIds.length; i += 1) {
        const fid = uniqueIds[i];
        let existing = room.library.find((m) => m.type === 'drive' && m.driveId === fid);
        if (!existing) {
          existing = {
            id: createSafeId('drv'),
            type: 'drive',
            title: customTitle ? `${customTitle} (${i + 1})` : `Vidéo Drive ${i + 1} (${fid.slice(0, 6)})`,
            driveId: fid,
            size: null,
            mimeType: 'video/mp4',
            addedBy: req.user.name,
            addedAt: Date.now(),
          };
          room.library.push(existing);
        }
        addedItems.push(getClientLibraryItem(existing));
      }

      saveRooms();
      broadcastLibrary(room);
      if (autoSelect && addedItems.length > 0) {
        selectMediaInternal(room, addedItems[0].id, req.user.name);
      }

      return res.json({
        ok: true,
        kind: 'multi',
        items: addedItems,
      });
    }

    // Case 3: Single Drive file link or ID
    const driveId = uniqueIds[0] || extractDriveFileId(rawInput);
    if (!driveId) {
      return res.status(400).json({
        error: 'INVALID_DRIVE_URL',
        message: 'Lien Google Drive invalide. Collez un lien de fichier ou de dossier partagé.',
      });
    }

    let detectedTitle = customTitle;
    let detectedSize = null;
    let detectedMime = 'video/mp4';
    let warning = null;

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 6000);
    try {
      const probeResp = await openDriveStream(driveId, 'bytes=0-1023', ac.signal);
      if (probeResp.status === 200 || probeResp.status === 206) {
        const contentRange = probeResp.headers.get('content-range');
        if (contentRange) {
          const totalMatch = contentRange.match(/\/(\d+)$/);
          if (totalMatch) detectedSize = Number(totalMatch[1]);
        } else {
          const cl = probeResp.headers.get('content-length');
          if (cl) detectedSize = Number(cl);
        }
        const cType = probeResp.headers.get('content-type');
        if (cType && cType.startsWith('video/')) detectedMime = cType.split(';')[0];
        if (!detectedTitle) {
          const dispName = parseFilenameFromDisposition(probeResp.headers.get('content-disposition'));
          if (dispName) detectedTitle = dispName.replace(VIDEO_EXT_REGEX, '');
        }
      } else {
        warning = `Statut Google Drive HTTP ${probeResp.status}. Vérifiez que le fichier est bien public.`;
      }
      try {
        await probeResp.body?.cancel();
      } catch {
        // ignore
      }
    } catch (err) {
      if (err.statusCode === 403 || err.statusCode === 429) {
        clearTimeout(timer);
        return res.status(err.statusCode).json({ error: 'DRIVE_ACCESS_ERROR', message: err.message });
      }
      warning = err.name === 'AbortError'
        ? 'Vérification Drive trop lente, le lien a été ajouté quand même.'
        : err.message;
    } finally {
      clearTimeout(timer);
    }

    const newItem = {
      id: createSafeId('drv'),
      type: 'drive',
      title: detectedTitle || `Vidéo Drive (${driveId.slice(0, 6)})`,
      driveId,
      size: detectedSize,
      mimeType: detectedMime,
      addedBy: req.user.name,
      addedAt: Date.now(),
    };

    room.library.push(newItem);
    saveRooms();
    broadcastLibrary(room);
    if (autoSelect) {
      selectMediaInternal(room, newItem.id, req.user.name);
    }

    return res.json({
      ok: true,
      kind: 'file',
      item: getClientLibraryItem(newItem),
      warning,
    });
  });

  app.post('/api/source/drive/pick', requireAuth, (req, res) => {
    const room = req.room;
    const driveId = String(req.body?.driveId ?? '').trim();
    const rawTitle = String(req.body?.title ?? '').trim().slice(0, 120);
    const autoSelect = req.body?.autoSelect !== false;

    if (!/^[a-zA-Z0-9_-]{15,80}$/.test(driveId)) {
      return res.status(400).json({ error: 'INVALID_DRIVE_ID', message: 'Identifiant Drive invalide.' });
    }

    let item = room.library.find((m) => m.type === 'drive' && m.driveId === driveId);
    if (!item) {
      item = {
        id: createSafeId('drv'),
        type: 'drive',
        title: rawTitle.replace(VIDEO_EXT_REGEX, '') || `Vidéo Drive (${driveId.slice(0, 6)})`,
        driveId,
        size: null,
        mimeType: getMimeByExtension(path.extname(rawTitle)),
        addedBy: req.user.name,
        addedAt: Date.now(),
      };
      room.library.push(item);
      saveRooms();
      broadcastLibrary(room);
    }

    if (autoSelect) {
      selectMediaInternal(room, item.id, req.user.name);
    }

    return res.json({ ok: true, item: getClientLibraryItem(item) });
  });

  app.post('/api/source/drive/add-all', requireAuth, (req, res) => {
    const room = req.room;
    const files = Array.isArray(req.body?.files) ? req.body.files : [];
    const selectFirst = Boolean(req.body?.selectFirst);

    let addedCount = 0;
    let firstItemId = null;

    for (const f of files) {
      const id = String(f?.id ?? '').trim();
      const name = String(f?.name ?? '').trim().slice(0, 120);
      if (!/^[a-zA-Z0-9_-]{15,80}$/.test(id)) continue;

      let existing = room.library.find((m) => m.type === 'drive' && m.driveId === id);
      if (!existing) {
        existing = {
          id: createSafeId('drv'),
          type: 'drive',
          title: name.replace(VIDEO_EXT_REGEX, '') || `Vidéo Drive (${id.slice(0, 6)})`,
          driveId: id,
          size: f?.size ? Number(f.size) : null,
          mimeType: getMimeByExtension(path.extname(name)),
          addedBy: req.user.name,
          addedAt: Date.now(),
        };
        room.library.push(existing);
        addedCount += 1;
      }
      if (!firstItemId) firstItemId = existing.id;
    }

    saveRooms();
    broadcastLibrary(room);

    if (selectFirst && firstItemId) {
      selectMediaInternal(room, firstItemId, req.user.name);
    }

    return res.json({
      ok: true,
      addedCount,
      library: getClientLibrary(room),
    });
  });

  app.delete('/api/source/drive/folder/:folderId', requireAuth, (req, res) => {
    const room = req.room;
    room.driveFolders = room.driveFolders.filter((f) => f.folderId !== req.params.folderId);
    saveRooms();
    broadcastLibrary(room);
    res.json({ ok: true });
  });

  app.head('/api/stream/drive/:driveId', requireAuth, async (req, res) => {
    const driveId = req.params.driveId;
    if (!/^[a-zA-Z0-9_-]{15,80}$/.test(driveId)) return res.status(400).end();

    const cached = driveCache.get(driveId);
    if (cached && cached.expiresAt > Date.now() && cached.contentLength) {
      res.setHeader('Content-Type', cached.contentType || 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', cached.contentLength);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.status(200).end();
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 6000);
    try {
      const probe = await openDriveStream(driveId, 'bytes=0-0', ac.signal);
      let totalLen = null;
      const cr = probe.headers.get('content-range');
      if (cr) {
        const m = cr.match(/\/(\d+)$/);
        if (m) totalLen = Number(m[1]);
      } else {
        const cl = probe.headers.get('content-length');
        if (cl) totalLen = Number(cl);
      }
      const rawCt = probe.headers.get('content-type') || 'video/mp4';
      try { await probe.body?.cancel(); } catch { /* ignore */ }

      res.setHeader('Content-Type', rawCt.includes('octet-stream') ? 'video/mp4' : rawCt);
      res.setHeader('Accept-Ranges', 'bytes');
      if (totalLen) res.setHeader('Content-Length', totalLen);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.status(200).end();
    } catch {
      return res.status(502).end();
    } finally {
      clearTimeout(timer);
    }
  });

  async function fetchDrivePartBuffer(driveId, partStart, partEnd) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15000);
      try {
        const resp = await openDriveStream(driveId, `bytes=${partStart}-${partEnd}`, ac.signal);
        if (!resp.ok && resp.status !== 206) {
          try { await resp.body?.cancel(); } catch { /* ignore */ }
          driveCache.delete(driveId);
          if (attempt === 1) throw new Error(`HTTP ${resp.status}`);
          continue;
        }
        const ab = await resp.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length === 0) {
          driveCache.delete(driveId);
          if (attempt === 1) throw new Error('Empty Drive part');
          continue;
        }
        // Cache total length if discovered
        const cr = resp.headers.get('content-range');
        const cached = driveCache.get(driveId);
        if (cr && cached && !cached.contentLength) {
          const m = cr.match(/\/(\d+)$/);
          if (m) cached.contentLength = Number(m[1]);
        }
        return buf;
      } catch (err) {
        if (attempt === 1) throw err;
        driveCache.delete(driveId);
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error('Failed to fetch Drive part');
  }

  app.get('/api/stream/drive/:driveId', requireAuth, async (req, res) => {
    const driveId = req.params.driveId;
    if (!/^[a-zA-Z0-9_-]{15,80}$/.test(driveId)) {
      return res.status(400).json({ error: 'INVALID_DRIVE_ID' });
    }

    // Fast path: serve single-part ranges (and open-ended bytes=start-) from shared 64 MB LRU PartCache
    // and silently prefetch the next 2 parts (+8 MB ahead) for zero-stall playback on 10 GB+ movies.
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = String(rangeHeader).match(/^bytes=(\d+)-(\d*)$/);
      if (m) {
        const start = Number(m[1]);
        const cachedMeta = driveCache.get(driveId);
        const totalSize = cachedMeta?.contentLength || null;
        const partIdx = Math.floor(start / PART_SIZE);
        const partStart = partIdx * PART_SIZE;
        const partEnd = totalSize ? Math.min(partStart + PART_SIZE - 1, totalSize - 1) : partStart + PART_SIZE - 1;
        const requestedEnd = m[2] === '' ? partEnd : Math.min(Number(m[2]), totalSize ? totalSize - 1 : Number(m[2]));

        if (Number.isFinite(start) && Number.isFinite(requestedEnd) && requestedEnd >= start && requestedEnd <= partEnd && (!totalSize || start < totalSize)) {
          try {
            const key = `drv:${driveId}:${partIdx}`;
            const partBuf = await partCache.getOrFetch(key, () => fetchDrivePartBuffer(driveId, partStart, partEnd));
            const actualTotal = driveCache.get(driveId)?.contentLength || totalSize;
            const sliceStart = Math.max(0, start - partStart);
            const sliceEnd = Math.min(partBuf.length - 1, requestedEnd - partStart);
            if (sliceEnd >= sliceStart) {
              const slice = partBuf.subarray(sliceStart, sliceEnd + 1);
              const outEnd = start + slice.length - 1;
              const contentType = driveCache.get(driveId)?.contentType || 'video/mp4';

              res.status(206);
              res.setHeader('Content-Type', contentType);
              res.setHeader('Accept-Ranges', 'bytes');
              res.setHeader('Cache-Control', 'private, max-age=3600');
              res.setHeader('Content-Length', slice.length);
              res.setHeader('Content-Range', `bytes ${start}-${outEnd}/${actualTotal || '*'}`);
              res.end(slice);

              // Background prefetch next 2 parts (+8 MB ahead)
              if (!actualTotal || (partIdx + 1) * PART_SIZE < actualTotal) {
                const n1Start = (partIdx + 1) * PART_SIZE;
                const n1End = actualTotal ? Math.min(n1Start + PART_SIZE - 1, actualTotal - 1) : n1Start + PART_SIZE - 1;
                partCache.prefetch(`drv:${driveId}:${partIdx + 1}`, () => fetchDrivePartBuffer(driveId, n1Start, n1End));
              }
              if (actualTotal && (partIdx + 2) * PART_SIZE < actualTotal) {
                const n2Start = (partIdx + 2) * PART_SIZE;
                const n2End = Math.min(n2Start + PART_SIZE - 1, actualTotal - 1);
                partCache.prefetch(`drv:${driveId}:${partIdx + 2}`, () => fetchDrivePartBuffer(driveId, n2Start, n2End));
              }
              return;
            }
          } catch {
            // Fall through cleanly to direct stream proxy below
          }
        }
      }
    }

    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      let upstream = await openDriveStream(driveId, capOpenEndedRange(rangeHeader), ac.signal);
      // One automatic retry with evicted cache on transient upstream failure (e.g. expired Drive token mid-movie)
      if (!upstream.ok && upstream.status !== 206 && upstream.status !== 403 && upstream.status !== 404) {
        try { await upstream.body?.cancel(); } catch { /* ignore */ }
        driveCache.delete(driveId);
        upstream = await openDriveStream(driveId, capOpenEndedRange(rangeHeader), ac.signal);
      }

      if (!upstream.ok && upstream.status !== 206) {
        try {
          await upstream.body?.cancel();
        } catch {
          // ignore
        }
        return res.status(upstream.status || 502).json({
          error: 'DRIVE_STREAM_ERROR',
          message: `Google Drive a retourné HTTP ${upstream.status}.`,
        });
      }

      const rawContentType = upstream.headers.get('content-type') || 'video/mp4';
      const contentType = rawContentType.includes('octet-stream') ? 'video/mp4' : rawContentType;

      res.status(upstream.status);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, max-age=3600');

      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);

      if (!upstream.body) return res.end();
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      res.on('close', () => nodeStream.destroy());
      nodeStream.pipe(res);
    } catch (err) {
      if (err.name === 'AbortError') return;
      if (!res.headersSent) {
        res.status(err.statusCode || 502).json({
          error: 'DRIVE_PROXY_FAILED',
          message: err.message || 'Erreur streaming Google Drive.',
        });
      }
    }
  });

  // -------------------------------------------------------------------------
  // Direct External URL Source & Proxy
  // -------------------------------------------------------------------------
  app.post('/api/source/url', requireAuth, (req, res) => {
    const room = req.room;
    const rawUrl = String(req.body?.url ?? '').trim();
    const customTitle = String(req.body?.title ?? '').trim().slice(0, 120);
    const proxy = Boolean(req.body?.proxy);

    let normalized;
    try {
      normalized = normalizeExternalVideoUrl(rawUrl);
    } catch {
      return res.status(400).json({
        error: 'INVALID_URL',
        message: 'Lien vidéo invalide (doit commencer par https:// ou http://).',
      });
    }

    let guessedTitle = customTitle;
    if (!guessedTitle) {
      try {
        const u = new URL(normalized);
        const base = path.basename(u.pathname);
        if (base && base !== '/') {
          guessedTitle = decodeURIComponent(base).replace(VIDEO_EXT_REGEX, '');
        }
      } catch {
        // ignore
      }
    }

    const newItem = {
      id: createSafeId('url'),
      type: 'url',
      title: guessedTitle || 'Vidéo externe',
      url: normalized,
      proxy,
      mimeType: getMimeByExtension(path.extname(new URL(normalized).pathname)),
      addedBy: req.user.name,
      addedAt: Date.now(),
    };

    room.library.push(newItem);
    saveRooms();
    broadcastLibrary(room);
    selectMediaInternal(room, newItem.id, req.user.name);

    res.json({ ok: true, item: getClientLibraryItem(newItem) });
  });

  app.head('/api/stream/url/:id', requireAuth, async (req, res) => {
    const item = req.room.library.find((m) => m.id === req.params.id && m.type === 'url');
    if (!item || !item.url) return res.status(404).end();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 6000);
    try {
      const upstream = await fetch(item.url, {
        method: 'HEAD',
        headers: { 'User-Agent': FETCH_USER_AGENT },
        redirect: 'follow',
        signal: ac.signal,
      });
      if (!upstream.ok) return res.status(upstream.status || 502).end();
      const rawType = upstream.headers.get('content-type') || 'video/mp4';
      res.setHeader('Content-Type', rawType.includes('octet-stream') ? 'video/mp4' : rawType);
      const ar = upstream.headers.get('accept-ranges');
      if (ar) res.setHeader('Accept-Ranges', ar);
      const cl = upstream.headers.get('content-length');
      if (cl) res.setHeader('Content-Length', cl);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.status(200).end();
    } catch {
      return res.status(502).end();
    } finally {
      clearTimeout(timer);
    }
  });

  app.get('/api/stream/url/:id', requireAuth, async (req, res) => {
    const item = req.room.library.find((m) => m.id === req.params.id && m.type === 'url');
    if (!item || !item.url) {
      return res.status(404).end();
    }

    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      const headers = { 'User-Agent': FETCH_USER_AGENT };
      if (req.headers.range) headers['Range'] = capOpenEndedRange(req.headers.range);
      const upstream = await fetch(item.url, { method: 'GET', headers, redirect: 'follow', signal: ac.signal });
      if (!upstream.ok && upstream.status !== 206) {
        try {
          await upstream.body?.cancel();
        } catch {
          // ignore
        }
        return res.status(upstream.status || 502).end();
      }

      const rawType = upstream.headers.get('content-type') || 'video/mp4';
      res.status(upstream.status);
      res.setHeader('Content-Type', rawType.includes('octet-stream') ? 'video/mp4' : rawType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, max-age=3600');

      const cl = upstream.headers.get('content-length');
      if (cl) res.setHeader('Content-Length', cl);
      const cr = upstream.headers.get('content-range');
      if (cr) res.setHeader('Content-Range', cr);

      if (!upstream.body) return res.end();
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      res.on('close', () => nodeStream.destroy());
      nodeStream.pipe(res);
    } catch (err) {
      if (err.name === 'AbortError') return;
      if (!res.headersSent) res.status(502).end();
    }
  });

  // -------------------------------------------------------------------------
  // Local Video Streaming with Full HTTP Range Support (iOS Safari ready)
  // -------------------------------------------------------------------------
  app.head('/api/stream/local/:id', requireAuth, (req, res) => {
    const item = req.room.library.find((m) => m.id === req.params.id && m.type === 'local');
    if (!item || !item.filename) return res.status(404).end();
    const filePath = path.join(UPLOAD_DIR, path.basename(item.filename));
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return res.status(404).end();
    }
    const contentType = item.mimeType || getMimeByExtension(path.extname(filePath));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.status(200).end();
  });

  app.get('/api/stream/local/:id', requireAuth, (req, res) => {
    const item = req.room.library.find((m) => m.id === req.params.id && m.type === 'local');
    if (!item || !item.filename) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }

    const filePath = path.join(UPLOAD_DIR, path.basename(item.filename));
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return res.status(404).json({ error: 'FILE_MISSING' });
    }

    const total = stat.size;
    const contentType = item.mimeType || getMimeByExtension(path.extname(filePath));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const match = String(rangeHeader).match(/bytes=(\d*)-(\d*)/);
      if (!match) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
      }

      let start = match[1] === '' ? null : Number(match[1]);
      let end = match[2] === '' ? null : Number(match[2]);

      if (start === null && end !== null) {
        start = Math.max(0, total - end);
        end = total - 1;
      } else {
        if (start === null) start = 0;
        if (end === null) {
          end = Math.min(start + STREAM_CHUNK_BYTES - 1, total - 1);
        } else if (end >= total) {
          end = total - 1;
        }
      }

      if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= total || end < start) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
      }

      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', chunkSize);

      const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 256 * 1024 });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    } else {
      res.status(200);
      res.setHeader('Content-Length', total);
      const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    }
  });

  app.get(/^\/(?!api|socket\.io).*/, (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  // -------------------------------------------------------------------------
  // Socket.IO Room-Scoped Sync Engine
  // -------------------------------------------------------------------------
  io.use((socket, next) => {
    const authToken = socket.handshake.auth?.token;
    const headerAuth = socket.handshake.headers?.authorization?.startsWith('Bearer ')
      ? socket.handshake.headers.authorization.slice(7).trim()
      : null;
    const cookies = parseCookies(socket.request);
    const token = authToken || headerAuth || cookies.cineduo_token;
    const payload = verifyToken(token);

    if (!payload) {
      return next(new Error('UNAUTHORIZED'));
    }

    const room = getRoomByCode(payload.roomCode);
    if (!room) {
      return next(new Error('ROOM_NOT_FOUND'));
    }

    if (room.isSpecial && !room.users.has(payload.clientId) && room.users.size >= MAX_USERS_SPECIAL_ROOM) {
      return next(new Error('ROOM_FULL'));
    }

    socket.user = payload;
    socket.room = room;
    next();
  });

  io.on('connection', (socket) => {
    const room = socket.room;
    const ch = roomChannel(room);
    const { clientId, name } = socket.user;
    const existing = room.users.get(clientId);
    const isReconnect = Boolean(existing);

    socket.join(ch);

    if (existing) {
      if (existing.disconnectTimer) {
        clearTimeout(existing.disconnectTimer);
        existing.disconnectTimer = null;
      }
      if (existing.socketId && existing.socketId !== socket.id) {
        const oldSock = io.sockets.sockets.get(existing.socketId);
        if (oldSock) oldSock.disconnect(true);
      }
      existing.socketId = socket.id;
      existing.name = name;
      existing.connected = true;
      existing.buffering = false;
    } else {
      room.users.set(clientId, {
        clientId,
        name,
        color: pickUserColor(room, clientId),
        socketId: socket.id,
        connected: true,
        disconnectTimer: null,
        buffering: false,
        latencyMs: 0,
        readyMediaId: null,
        preloadPct: 0,
        loadedBytes: 0,
        totalBytes: 0,
        speedBps: 0,
        etaSec: null,
        isReady: false,
      });
    }

    const activeMedia = getActiveMedia(room);
    socket.emit('room:init', {
      room: serializeRoomSummary(room),
      users: serializeUsers(room),
      playbackState: { ...room.playbackState, livePosition: getComputedPosition(room) },
      library: getClientLibrary(room),
      driveFolders: room.driveFolders,
      activeMedia: activeMedia ? getClientLibraryItem(activeMedia) : null,
      storageUsedBytes: getStorageUsedBytes(room),
      maxUploadBytes: MAX_UPLOAD_BYTES,
      chatHistory: room.chatHistory,
      serverNow: Date.now(),
      me: { clientId, name, color: room.users.get(clientId)?.color || USER_COLORS[0] },
    });

    io.to(ch).emit('room:users', { users: serializeUsers(room) });
    broadcastLobbyUpdate();

    if (!isReconnect) {
      addSystemMessage(room, `${name} a rejoint la salle.`);
    }

    socket.on('sync:ping', (data, ack) => {
      const t0 = typeof data?.t0 === 'number' ? data.t0 : Date.now();
      const serverNow = Date.now();
      const user = room.users.get(clientId);
      if (user && typeof data?.rtt === 'number' && data.rtt >= 0 && data.rtt < 10000) {
        user.latencyMs = Math.round(data.rtt);
      }
      const reply = { t0, serverNow };
      if (typeof ack === 'function') ack(reply);
      else socket.emit('sync:pong', reply);
    });

    socket.on('playback:action', (payload) => {
      if (!payload || typeof payload !== 'object') return;
      const type = String(payload.type || '');
      const now = Date.now();
      const user = room.users.get(clientId);
      const actor = user?.name || name;
      const ps = room.playbackState;

      if (type === 'play' || type === 'forceStart') {
        ps.waitingForAllReady = false;
        ps.preloadStartedAt = null;
        ps.isPlaying = true;
        ps.position = typeof payload.position === 'number' && Number.isFinite(payload.position)
          ? Math.max(0, payload.position)
          : getComputedPosition(room);
        ps.updatedAt = now;
        ps.updatedBy = actor;
        ps.version += 1;
      } else if (type === 'pause') {
        ps.isPlaying = false;
        ps.position = typeof payload.position === 'number' && Number.isFinite(payload.position)
          ? Math.max(0, payload.position)
          : getComputedPosition(room);
        ps.updatedAt = now;
        ps.updatedBy = actor;
        ps.version += 1;
      } else if (type === 'seek') {
        ps.position = typeof payload.position === 'number' && Number.isFinite(payload.position)
          ? Math.max(0, payload.position)
          : ps.position;
        ps.updatedAt = now;
        ps.updatedBy = actor;
        ps.version += 1;
      } else if (type === 'rate') {
        const rate = Number(payload.playbackRate);
        if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) return;
        ps.position = getComputedPosition(room);
        ps.playbackRate = rate;
        ps.updatedAt = now;
        ps.updatedBy = actor;
        ps.version += 1;
      } else if (type === 'toggleBufferSync') {
        ps.autoPauseOnBuffer = Boolean(payload.enabled);
        ps.version += 1;
      } else if (type === 'setPreloadThreshold') {
        const raw = String(payload.threshold ?? '').trim();
        if (raw === '1min') {
          ps.preloadMode = '1min';
          ps.requiredPreloadPct = 100;
        } else {
          const allowed = new Set([10, 25, 50, 100]);
          const threshold = Number(raw);
          if (!allowed.has(threshold)) return;
          ps.preloadMode = String(threshold);
          ps.requiredPreloadPct = threshold;
        }
        ps.version += 1;
        io.to(ch).emit('playback:state', {
          playbackState: { ...ps, livePosition: getComputedPosition(room) },
          serverNow: now,
          actor,
          actionType: 'thresholdChanged',
        });
        checkAllReadyAndStart(room);
        return;
      } else {
        return;
      }

      io.to(ch).emit('playback:state', {
        playbackState: { ...ps, livePosition: getComputedPosition(room) },
        serverNow: now,
        actor,
        actionType: type,
      });
      if (type === 'play' || type === 'pause' || type === 'seek' || type === 'forceStart') {
        broadcastLobbyUpdate();
      }
    });

    socket.on('player:preload', (data) => {
      const user = room.users.get(clientId);
      if (!user || !data || typeof data !== 'object') return;
      const mediaId = String(data.mediaId || '');
      if (!mediaId || mediaId !== room.playbackState.mediaId) return;

      const loadedBytes = Math.max(0, Number(data.loadedBytes) || 0);
      const totalBytes = Math.max(0, Number(data.totalBytes) || 0);
      const rawPct = typeof data.percent === 'number'
        ? data.percent
        : (totalBytes > 0 ? Math.round((loadedBytes / totalBytes) * 100) : 0);
      const requiredPct = Number(room.playbackState.requiredPreloadPct) || 100;
      const isOneMin = room.playbackState.preloadMode === '1min';
      const ready = isOneMin
        ? Boolean(data.ready)
        : (Boolean(data.ready) || rawPct >= requiredPct);
      const preloadPct = ready
        ? (isOneMin ? 100 : Math.max(requiredPct, Math.min(100, Math.round(rawPct || requiredPct))))
        : Math.max(0, Math.min(99, Math.round(rawPct)));
      const speedBps = Math.max(0, Number(data.speedBps) || 0);
      const etaSec = (typeof data.etaSec === 'number' && Number.isFinite(data.etaSec) && data.etaSec >= 0)
        ? Math.round(data.etaSec)
        : null;

      user.readyMediaId = mediaId;
      user.preloadPct = preloadPct;
      user.loadedBytes = loadedBytes;
      user.totalBytes = totalBytes;
      user.speedBps = speedBps;
      user.etaSec = ready ? 0 : etaSec;
      user.isReady = ready;

      io.to(ch).emit('room:users', { users: serializeUsers(room) });
      checkAllReadyAndStart(room);
    });

    socket.on('player:buffering', (data) => {
      const user = room.users.get(clientId);
      if (!user) return;
      const isBuffering = Boolean(data?.buffering);
      user.buffering = isBuffering;
      io.to(ch).emit('room:users', { users: serializeUsers(room) });

      if (isBuffering && room.playbackState.isPlaying && room.playbackState.autoPauseOnBuffer) {
        const now = Date.now();
        room.playbackState.position = getComputedPosition(room);
        room.playbackState.isPlaying = false;
        room.playbackState.updatedAt = now;
        room.playbackState.updatedBy = user.name;
        room.playbackState.version += 1;
        io.to(ch).emit('playback:state', {
          playbackState: { ...room.playbackState },
          serverNow: now,
          actor: user.name,
          actionType: 'bufferingPause',
        });
      }
    });

    socket.on('chat:message', (data) => {
      const text = String(data?.text ?? '').trim().slice(0, 500);
      if (!text) return;
      const user = room.users.get(clientId);
      const msg = {
        id: createSafeId('msg'),
        type: 'user',
        clientId,
        name: user?.name || name,
        color: user?.color || USER_COLORS[0],
        text,
        timestamp: Date.now(),
      };
      room.chatHistory.push(msg);
      if (room.chatHistory.length > 50) room.chatHistory.shift();
      io.to(ch).emit('chat:message', msg);
    });

    socket.on('disconnect', () => {
      const user = room.users.get(clientId);
      if (!user || user.socketId !== socket.id) return;
      user.connected = false;
      user.buffering = false;
      io.to(ch).emit('room:users', { users: serializeUsers(room) });
      checkAllReadyAndStart(room);

      if (user.disconnectTimer) clearTimeout(user.disconnectTimer);
      user.disconnectTimer = setTimeout(() => {
        const current = room.users.get(clientId);
        if (current && !current.connected && current.socketId === socket.id) {
          room.users.delete(clientId);
          io.to(ch).emit('room:users', { users: serializeUsers(room) });
          addSystemMessage(room, `${current.name} a quitté la salle.`);
          broadcastLobbyUpdate();
        }
      }, DISCONNECT_GRACE_MS);
    });
  });

  function close() {
    for (const room of rooms.values()) {
      for (const user of room.users.values()) {
        if (user.disconnectTimer) clearTimeout(user.disconnectTimer);
      }
    }
    return new Promise((resolve) => {
      io.close(() => {
        server.close(() => resolve());
      });
    });
  }

  return {
    app,
    server,
    io,
    port: PORT,
    maxRooms: MAX_ROOMS,
    enableSpecialRoom: ENABLE_SPECIAL_ROOM,
    specialRoomCode: SPECIAL_ROOM_CODE,
    specialRoomName: SPECIAL_ROOM_NAME,
    specialRoomPassword: SPECIAL_ROOM_PASSWORD,
    rooms,
    close,
  };
}

// ---------------------------------------------------------------------------
// Direct Execution Entrypoint
// ---------------------------------------------------------------------------
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const instance = createCineDuoApp();
  const { server, port, maxRooms, enableSpecialRoom, specialRoomCode, specialRoomName, specialRoomPassword } = instance;

  server.listen(port, '0.0.0.0', () => {
    const lanIps = getLanAddresses();
    console.log('');
    console.log('--------------------------------------------------------');
    console.log('  Cinema - Serveur multi-salles pret');
    console.log('--------------------------------------------------------');
    console.log(`  PC (local)     : http://localhost:${port}`);
    for (const ip of lanIps) {
      console.log(`  iPad / Tel     : http://${ip}:${port}`);
    }
    if (enableSpecialRoom) {
      console.log(`  Salle speciale : ${specialRoomName}`);
      console.log(`  Code / MDP     : ${specialRoomCode} / ${specialRoomPassword}`);
    }
    console.log(`  Limite         : ${maxRooms} salles max (illimite par salle)`);
    console.log('--------------------------------------------------------');
    console.log('');
  });
}
