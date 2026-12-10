#!/usr/bin/env node
/**
 * zylos-zalo-personal — Zalo personal account channel for Zylos Agent
 *
 * Uses zca-js to automate a personal Zalo account via reverse-engineered
 * Zalo Web protocol. Supports DMs, groups, files, reactions, typing.
 *
 * WARNING: Unofficial API — risk of account ban and API breakage.
 */

import { execFile } from 'child_process';
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import dns from 'dns/promises';
import { Zalo, LoginQRCallbackEventType, ThreadType, Reactions } from 'zca-js';

import { loadConfig, saveConfig, DATA_DIR, SEND_SOCKET } from './lib/config.js';
import {
  hasOwner, bindOwner, isOwner, isDmAllowed,
  isGroupAllowed, isGroupSenderAllowed, getGroupConfig, getGroupMode, isGroupActionAllowed, registerGroup
} from './lib/auth.js';
import {
  logAndRecord, ensureReplay, getHistory, formatMessage
} from './lib/context.js';
import {
  isPrivateIp, isAllowedDownloadHost, isIpLikeHostname, validateUrlSyntax, validatePublicHttpsUrlSyntax
} from './lib/url-validator.js';
import { loadSeenDmUsers, sendDmWelcomeIfFirstSeen } from './lib/dm-welcome.js';
import {
  loadPairingState, getPairingStatus, markPairingPending, savePairingState, buildPairingNotification
} from './lib/dm-pairing.js';
import {
  applyOwnerPairingCommand,
  ownerPairingReplyFor,
  resolveOwnerPairingCommandForSender,
  sendOwnerPairingDm
} from './lib/pairing-owner.js';
import {
  buildUndoAwarenessText, getUndoActorId, getUndoCacheKeys,
  getUndoDeletedMessageId, getUndoThreadId
} from './lib/undo.js';
import { getTranscriptionProvider, transcribeAudio } from './lib/transcribe.js';
import { extractVoiceUrl, isVoiceMessageData, summarizeVoiceContentShape } from './lib/voice.js';
import { requestPinned } from './lib/pinned-request.js';
import {
  cleanupMediaTree, sweepTimestampCache, truncateLogFileAtomic, unlinkQuiet
} from './lib/resource-lifecycle.js';
import { createGroupMembersCache, getGroupMembers } from './lib/group-members.js';
import { buildReplyTo, cacheKeysForMessage, cacheRecordFromMessage } from './lib/reply-to.js';
import { safeId } from './lib/ids.js';
import { sendAttachments } from './lib/send-attachments.js';

const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return 'unknown';
  }
})();

const C4_RECEIVE = path.join(process.env.HOME, 'zylos/.claude/skills/comm-bridge/scripts/c4-receive.js');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const CREDENTIALS_PATH = path.join(SESSIONS_DIR, 'credentials.json');
const INTERNAL_TOKEN_PATH = path.join(SESSIONS_DIR, '.internal-token');

async function sendTextAction(action, chatId, threadType) {
  const content = { msg: action.text };
  if (Array.isArray(action.styles) && action.styles.length) content.styles = action.styles;
  if (action.quote) {
    const quote = typeof action.quote === 'object' && action.quote.msgId
      ? action.quote
      : messageCache.get(String(action.quote));
    if (quote) {
      try {
        await api.sendMessage({ ...content, quote }, chatId, threadType);
        return;
      } catch (err) {
        console.warn(`[zalo-personal] Quote-reply failed (${err.message}), falling back to plain text`);
      }
    }
  }
  await api.sendMessage(content, chatId, threadType);
}

fs.mkdirSync(SESSIONS_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(MEDIA_DIR, { recursive: true, mode: 0o700 });

let config = loadConfig();
const seenDmUsers = loadSeenDmUsers();

function repairPermissions() {
  const configPath = path.join(DATA_DIR, 'config.json');
  try { fs.chmodSync(DATA_DIR, 0o700); } catch {}
  try { if (fs.existsSync(configPath)) fs.chmodSync(configPath, 0o600); } catch {}
  for (const sub of ['logs', 'media', 'typing', 'sessions']) {
    try { fs.chmodSync(path.join(DATA_DIR, sub), 0o700); } catch {}
  }
  try { if (fs.existsSync(CREDENTIALS_PATH)) fs.chmodSync(CREDENTIALS_PATH, 0o600); } catch {}
  try { if (fs.existsSync(INTERNAL_TOKEN_PATH)) fs.chmodSync(INTERNAL_TOKEN_PATH, 0o600); } catch {}
  const logsDir = path.join(DATA_DIR, 'logs');
  try {
    for (const f of fs.readdirSync(logsDir)) {
      if (f.endsWith('.jsonl')) {
        try { fs.chmodSync(path.join(logsDir, f), 0o600); } catch {}
      }
    }
  } catch {}
}
repairPermissions();

let api = null;
let ownId = null;
let stopped = false;
let wsHealthy = false;
let disconnectedSince = null;
let disconnectAlertTimer = null;
let lastSessionAlertAt = 0;

const MENTION_WINDOW_MS = 30000;
const recentMentions = new Map();
const pendingThinking = new Map();
const PENDING_THINKING_TTL_MS = 5 * 60 * 1000;
const c4ThreadQueues = new Map();
const c4RetryTimers = new Set();
const loggedVoiceShapes = new Set();

function createRateLimiter({ windowMs = 60_000, max = 60, maxKeys = 1000 } = {}) {
  const buckets = new Map();

  function sweep(now) {
    for (const [key, bucket] of buckets) {
      if (now - bucket.startedAt > windowMs) buckets.delete(key);
    }
    while (buckets.size > maxKeys) {
      buckets.delete(buckets.keys().next().value);
    }
  }

  return {
    allow(key = 'unknown', now = Date.now()) {
      sweep(now);
      const bucket = buckets.get(key);
      if (!bucket || now - bucket.startedAt > windowMs) {
        buckets.set(key, { startedAt: now, count: 1 });
        while (buckets.size > maxKeys) {
          buckets.delete(buckets.keys().next().value);
        }
        return true;
      }
      bucket.count += 1;
      return bucket.count <= max;
    },
    size() {
      return buckets.size;
    }
  };
}

const inboundRateLimiter = createRateLimiter({
  windowMs: config.features?.inbound_rate_limit?.window_ms || 60_000,
  max: config.features?.inbound_rate_limit?.max || 60
});

function enqueueByThread(threadId, task) {
  const key = String(threadId || 'unknown');
  const previous = c4ThreadQueues.get(key) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(task)
    .finally(() => {
      if (c4ThreadQueues.get(key) === next) c4ThreadQueues.delete(key);
    });
  c4ThreadQueues.set(key, next);
  return next;
}

function clearPendingThinking(correlationId) {
  const pending = pendingThinking.get(correlationId);
  if (pending && api) {
    api.addReaction(Reactions.NONE, {
      data: { msgId: pending.msgId, cliMsgId: pending.cliMsgId },
      threadId: pending.threadId,
      type: pending.threadType
    }).catch(() => {});
  }
  pendingThinking.delete(correlationId);
}

// ============================================================
// C4 bridge
// ============================================================

function parseC4Response(stdout) {
  if (!stdout) return null;
  try { return JSON.parse(stdout.trim()); } catch { return null; }
}

function execC4(source, endpoint, content, callback) {
  const args = [C4_RECEIVE, '--channel', source, '--endpoint', endpoint, '--json', '--content', content];
  execFile('node', args, { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 }, callback);
}

function sendToC4(source, endpoint, content, onReject, onFinalFailure, onDone) {
  if (!content) {
    if (onDone) onDone();
    return;
  }

  execC4(source, endpoint, content, (error, stdout) => {
    if (!error) {
      console.log(`[zalo-personal] Sent to C4: ${content.length > 60 ? content.substring(0, 60) + '...' : content}`);
      if (onDone) onDone();
      return;
    }
    const response = parseC4Response(stdout);
    if (response && response.ok === false && response.error?.message) {
      console.warn(`[zalo-personal] C4 rejected: ${response.error.message}`);
      if (onReject) onReject(response.error.message);
      if (onDone) onDone();
      return;
    }
    console.warn(`[zalo-personal] C4 send failed, retrying in 2s: ${error.message}`);
    const retryTimer = setTimeout(() => {
      c4RetryTimers.delete(retryTimer);
      execC4(source, endpoint, content, (retryError, retryStdout) => {
        if (!retryError) {
          if (onDone) onDone();
          return;
        }
        const r = parseC4Response(retryStdout);
        if (r?.ok === false && r.error?.message && onReject) {
          onReject(r.error.message);
        } else if (onFinalFailure) {
          console.error(`[zalo-personal] C4 delivery failed after retry: ${retryError.message}`);
          onFinalFailure();
        }
        if (onDone) onDone();
      });
    }, 2000);
    retryTimer.unref?.();
    c4RetryTimers.add(retryTimer);
  });
}

function sendToC4Queued(threadId, source, endpoint, content, onReject, onFinalFailure, onDone) {
  enqueueByThread(threadId, () => new Promise((resolve) => {
    sendToC4(source, endpoint, content, onReject, onFinalFailure, () => {
      if (onDone) onDone();
      resolve();
    });
  }));
}

function notifyOwnerSessionExpired(reason) {
  const now = Date.now();
  const cooldownMs = config.features?.session_alert?.cooldown_ms || 30 * 60 * 1000;
  if (lastSessionAlertAt && now - lastSessionAlertAt < cooldownMs) return;
  lastSessionAlertAt = now;
  const text = [
    '[Zalo Personal session alert]',
    reason || 'The saved Zalo Personal session appears to be unavailable.',
    'QR re-login may be required.'
  ].join('\n');
  sendToC4('zalo-personal', 'admin|type:session-expiry', text);
}

function scheduleDisconnectAlert(code, reason) {
  if (disconnectAlertTimer || stopped) return;
  const graceMs = config.features?.session_alert?.disconnect_grace_ms || 5 * 60 * 1000;
  disconnectAlertTimer = setTimeout(() => {
    disconnectAlertTimer = null;
    if (stopped || wsHealthy) return;
    notifyOwnerSessionExpired(`WebSocket has been disconnected since ${disconnectedSince || 'unknown'} (${code || 'unknown'} ${reason || ''}).`);
  }, graceMs);
  disconnectAlertTimer.unref?.();
}

function clearDisconnectAlert() {
  if (!disconnectAlertTimer) return;
  clearTimeout(disconnectAlertTimer);
  disconnectAlertTimer = null;
}

// ============================================================
// Typing indicator
// ============================================================

const TYPING_DIR = path.join(DATA_DIR, 'typing');
fs.mkdirSync(TYPING_DIR, { recursive: true, mode: 0o700 });

const TYPING_TIMEOUT = 120000;
const activeTyping = new Map();

function startTyping(threadId, correlationId, threadType) {
  if (api) {
    api.sendTypingEvent(threadId, threadType).catch(() => {});
  }
  const interval = setInterval(() => {
    if (api) api.sendTypingEvent(threadId, threadType).catch(() => {});
  }, 5000);
  const timeout = setTimeout(() => stopTyping(correlationId), TYPING_TIMEOUT);
  interval.unref?.();
  timeout.unref?.();
  activeTyping.set(correlationId, { interval, timeout, startedAt: Date.now() });
}

function stopTyping(correlationId) {
  const state = activeTyping.get(correlationId);
  if (!state) return;
  clearInterval(state.interval);
  clearTimeout(state.timeout);
  activeTyping.delete(correlationId);
}

function handleTypingDoneFile(filename) {
  if (!filename || !filename.endsWith('.done')) return;
  const correlationId = filename.replace('.done', '');
  const filePath = path.join(TYPING_DIR, filename);
  if (activeTyping.has(correlationId)) stopTyping(correlationId);
  try { fs.unlinkSync(filePath); } catch {}
}

let typingWatcher = null;
try {
  typingWatcher = fs.watch(TYPING_DIR, (eventType, filename) => {
    if (eventType === 'rename' && filename) handleTypingDoneFile(filename);
  });
  typingWatcher.on('error', () => { typingWatcher = null; });
} catch {}

const typingPollInterval = setInterval(() => {
  try {
    for (const f of fs.readdirSync(TYPING_DIR)) handleTypingDoneFile(f);
  } catch {}
  const now = Date.now();
  for (const [id, state] of activeTyping) {
    if (now - state.startedAt > TYPING_TIMEOUT) stopTyping(id);
  }
  for (const [key, ts] of recentMentions) {
    if (now - ts > MENTION_WINDOW_MS) recentMentions.delete(key);
  }
  for (const [id, entry] of pendingThinking) {
    if (entry.createdAt && now - entry.createdAt > PENDING_THINKING_TTL_MS) {
      clearPendingThinking(id);
    }
  }
  const MSG_CACHE_TTL_MS = 10 * 60 * 1000;
  for (const [id, entry] of messageCache) {
    if (entry.cachedAt && now - entry.cachedAt > MSG_CACHE_TTL_MS) messageCache.delete(id);
  }
  sweepTimestampCache(userNameCache, {
    ttlMs: USER_NAME_CACHE_TTL_MS,
    maxSize: USER_NAME_CACHE_MAX_SIZE,
    now,
  });
  groupMembersCache.sweep(now);
}, 30000);
typingPollInterval.unref?.();

// Clean stale markers
try {
  for (const f of fs.readdirSync(TYPING_DIR)) {
    try { fs.unlinkSync(path.join(TYPING_DIR, f)); } catch {}
  }
} catch {}

// ============================================================
// Endpoint builder
// ============================================================

function buildEndpoint(threadId, { messageId, threadType } = {}) {
  let endpoint = String(threadId);
  const typeStr = threadType === ThreadType.Group ? 'group' : 'dm';
  if (messageId) {
    const correlationId = safeId(`${threadId}:${messageId}`);
    endpoint += `|msg:${safeId(messageId)}|req:${correlationId}|type:${typeStr}`;
  }
  return endpoint;
}

// ============================================================
// User info cache + message cache (for quote-reply)
// ============================================================

const userNameCache = new Map();
const messageCache = new Map();
const groupMembersCache = createGroupMembersCache();
const USER_NAME_CACHE_TTL_MS = 10 * 60 * 1000;
const USER_NAME_CACHE_MAX_SIZE = 1000;

function cacheMessage(msgId, data) {
  const record = cacheRecordFromMessage(data);
  const keys = new Set([msgId, ...cacheKeysForMessage(data)].filter(v => v !== undefined && v !== null).map(String));
  for (const key of keys) messageCache.set(key, record);
  while (messageCache.size > 200) {
    const firstKey = messageCache.keys().next().value;
    messageCache.delete(firstKey);
  }
}

async function getUserName(userId) {
  const cached = userNameCache.get(userId);
  if (cached) return cached.name;
  try {
    const info = await api.getUserInfo(userId);
    if (info) {
      const profile = Object.values(info)[0];
      const name = profile?.zaloName || profile?.displayName || String(userId);
      userNameCache.set(userId, { name, cachedAt: Date.now() });
      sweepTimestampCache(userNameCache, {
        ttlMs: USER_NAME_CACHE_TTL_MS,
        maxSize: USER_NAME_CACHE_MAX_SIZE,
      });
      return name;
    }
  } catch {}
  return String(userId);
}

async function getGroupName(groupId) {
  const configuredName = getGroupConfig(config, groupId)?.name;
  if (configuredName) return configuredName;
  try {
    const info = await api.getGroupInfo([groupId]);
    const group = info?.gridInfoMap?.[groupId];
    if (group?.name) return group.name;
  } catch {}
  return String(groupId);
}

function isAuthorizedInboundEvent(threadId, senderId, isGroup) {
  if (isGroup) {
    if (config.groupPolicy === 'disabled') return false;
    if (!isGroupAllowed(config, threadId)) return false;
    return isGroupSenderAllowed(config, threadId, senderId);
  }
  return isDmAllowed(config, senderId);
}

// ============================================================
// Message handlers
// ============================================================

function isBotMentioned(data) {
  if (!ownId) return false;
  const mentions = data.mentions;
  if (!mentions || !Array.isArray(mentions)) return false;
  return mentions.some(m => String(m.uid) === String(ownId) || m.type === 1);
}

function stripBotMention(text, data) {
  if (!ownId || !text || !data.mentions || !Array.isArray(data.mentions)) return text;
  const botMentions = data.mentions
    .filter(m => String(m.uid) === String(ownId) && typeof m.pos === 'number' && typeof m.len === 'number')
    .sort((a, b) => b.pos - a.pos);
  let result = text;
  for (const m of botMentions) {
    result = result.slice(0, m.pos) + result.slice(m.pos + m.len);
  }
  return result.replace(/^\s+/, '').replace(/\s{2,}/g, ' ');
}

async function parseContent(content, { shouldDownload, msgType }) {
  let text = '';
  let mediaPath = null;
  let mediaMetadata = null;
  let voiceUrl = null;

  if (msgType === 'chat.voice') {
    voiceUrl = extractVoiceUrl(content);
    return { text: '[voice message]', mediaPath, mediaMetadata, voiceUrl };
  }

  if (typeof content === 'string') {
    text = content;
  } else if (content && typeof content === 'object') {
    if (content.params?.photoId || content.thumbUrl || content.hdUrl) {
      const imgUrl = content.hdUrl || content.normalUrl || content.thumbUrl || content.href;
      if (!shouldDownload) {
        text = content.desc || content.description || content.title || '[sent an image]';
        mediaMetadata = imgUrl ? `[image, url: ${imgUrl}]` : '[image]';
      } else if (imgUrl) {
        const buf = await downloadUrl(imgUrl);
        if (buf) {
          const ext = imgUrl.includes('.png') ? 'png' : 'jpg';
          const imgPath = path.join(MEDIA_DIR, `img_${Date.now()}.${ext}`);
          const tmpImg = `${imgPath}.tmp`;
          fs.writeFileSync(tmpImg, buf, { mode: 0o600 });
          fs.renameSync(tmpImg, imgPath);
          mediaPath = imgPath;
          text = content.desc || content.description || content.title || '[sent an image]';
        } else {
          text = '[sent an image — download failed]';
        }
      } else {
        text = '[sent an image]';
      }
    } else if (content.href) {
      const isZaloCdn = /\.(dlfl\.vn|zadn\.vn|zdn\.vn|zaloapp\.com)\//i.test(content.href);
      const isImageUrl = /\.(jpg|jpeg|png|gif|webp|bmp)(\?|$)/i.test(content.href) ||
                         /photo[-.].*\.(zdn\.vn|zadn\.vn)/i.test(content.href);
      const isDownloadable = isZaloCdn || (content.action === 'oa.open.inapp' && content.title);
      const isImage = isImageUrl;
      const fileName = isImage
        ? null
        : (content.title || (() => { try { return path.basename(new URL(content.href).pathname); } catch { return null; } })() || `file_${Date.now()}`);

      if (!isDownloadable) {
        text = `[sent a link: ${content.href}]`;
      } else if (!shouldDownload) {
        text = isImage
          ? (content.desc || content.description || content.title || '[sent an image]')
          : `[sent a file: ${fileName}]`;
        mediaMetadata = isImage ? `[image, url: ${content.href}]` : `[file: ${fileName}]`;
      } else {
        const ext = isImage ? (content.href.match(/\.(jpg|jpeg|png|gif|webp|bmp)/i)?.[1] || 'jpg') : null;
        const dlName = isImage ? `img_${Date.now()}.${ext}` : fileName;
        const safeName = dlName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const filePath = path.join(MEDIA_DIR, safeName);
        const buf = await downloadUrl(content.href);
        if (buf) {
          const tmpFile = `${filePath}.tmp`;
          fs.writeFileSync(tmpFile, buf, { mode: 0o600 });
          fs.renameSync(tmpFile, filePath);
          mediaPath = filePath;
          text = isImage ? (content.desc || content.description || content.title || '[sent an image]') : `[sent a file: ${content.title || dlName}]`;
        } else {
          text = isImage ? '[sent an image — download failed]' : `[sent a file: ${dlName} — download failed]`;
        }
      }
    } else if (content.id != null && content.type != null && content.catId != null) {
      text = `[sent a sticker]`;
    } else if (content.title) {
      text = `[attachment: ${content.title}]`;
    } else {
      text = JSON.stringify(content);
    }
  }

  if (!text && !mediaPath && !mediaMetadata) {
    text = '[unsupported message type]';
  }

  return { text, mediaPath, mediaMetadata, voiceUrl };
}

const DOWNLOAD_TIMEOUT_MS = 30000;

async function validateDownloadUrl(url) {
  const check = validateUrlSyntax(url);
  if (!check.valid) return null;
  try {
    const { address, family } = await dns.lookup(check.hostname);
    if (isPrivateIp(address)) return null;
    return { ...check, address, family };
  } catch { return null; }
}

async function validatePublicHttpsUrl(url) {
  const check = validatePublicHttpsUrlSyntax(url);
  if (!check.valid) return false;
  try {
    const { address } = await dns.lookup(check.hostname);
    return !isPrivateIp(address);
  } catch { return false; }
}

function redactUrlForLog(url) {
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return '[invalid url]';
  }
}

async function downloadUrl(url) {
  let pin = await validateDownloadUrl(url);
  if (!pin) {
    console.warn(`[zalo-personal] Download blocked: ${redactUrlForLog(url)}`);
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const maxBytes = (config.features?.max_download_mb || 50) * 1024 * 1024;
    let currentUrl = url;
    let redirects = 0;
    const MAX_REDIRECTS = 5;
    let resp;
    while (redirects <= MAX_REDIRECTS) {
      resp = await requestPinned(currentUrl, pin, controller.signal);
      if ([301, 302, 303, 307, 308].includes(resp.statusCode)) {
        const location = resp.headers.location;
        resp.resume();
        if (!location) return null;
        currentUrl = new URL(location, currentUrl).href;
        pin = await validateDownloadUrl(currentUrl);
        if (!pin) {
          console.warn(`[zalo-personal] Redirect blocked: ${redactUrlForLog(currentUrl)}`);
          return null;
        }
        redirects++;
        continue;
      }
      break;
    }
    if (redirects > MAX_REDIRECTS) return null;
    if (resp.statusCode < 200 || resp.statusCode >= 300) return null;
    const contentType = String(resp.headers['content-type'] || '');
    const allowedTypes = ['image/', 'application/octet-stream', 'video/', 'audio/',
      'application/pdf', 'application/zip', 'application/x-zip-compressed',
      'application/msword', 'application/vnd.openxmlformats-officedocument.',
      'text/plain'];
    if (!allowedTypes.some(t => contentType.startsWith(t))) {
      return null;
    }
    const contentLength = parseInt(String(resp.headers['content-length'] || '0'), 10);
    if (contentLength > maxBytes) return null;
    const chunks = [];
    let received = 0;
    for await (const chunk of resp) {
      received += chunk.length;
      if (received > maxBytes) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function logVoiceShapeOnce(content, reason) {
  const shape = summarizeVoiceContentShape(content);
  const key = `${reason}:${shape}`;
  if (loggedVoiceShapes.has(key)) return;
  loggedVoiceShapes.add(key);
  if (loggedVoiceShapes.size > 100) {
    loggedVoiceShapes.delete(loggedVoiceShapes.values().next().value);
  }
  console.warn(`[zalo-personal] Voice ${reason}; content shape: ${shape}`);
}

function voiceFileExtension(url) {
  try {
    const pathname = new URL(url).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (['.aac', '.m4a', '.mp3', '.ogg', '.wav', '.mp4'].includes(ext)) return ext;
  } catch {}
  return '.audio';
}

function scheduleVoiceTranscription({ voiceUrl, content, threadId, threadType, messageId, senderId, isGroup, groupName, userName }) {
  setImmediate(async () => {
    let voicePath = null;
    try {
      config = loadConfig();
      const audio = await downloadUrl(voiceUrl);
      if (!audio) {
        logVoiceShapeOnce(content, 'download failed');
        console.warn(`[zalo-personal] Voice download failed for ${messageId}`);
        return;
      }

      const ext = voiceFileExtension(voiceUrl);
      voicePath = path.join(MEDIA_DIR, `voice_${Date.now()}_${safeId(messageId)}${ext}`);
      const tmpPath = `${voicePath}.tmp`;
      fs.writeFileSync(tmpPath, audio, { mode: 0o600 });
      fs.renameSync(tmpPath, voicePath);

      const provider = getTranscriptionProvider(config.voiceTranscription, process.env, {
        modelPath: config.whisperModel || process.env.WHISPER_MODEL
      });
      if (!provider.available) {
        logVoiceShapeOnce(content, 'transcription unavailable');
        console.warn(`[zalo-personal] Voice transcription unavailable for ${messageId}`);
        return;
      }

      const transcript = await transcribeAudio(voicePath, {
        mode: config.voiceTranscription,
        modelPath: config.whisperModel || process.env.WHISPER_MODEL,
        provider,
      });
      if (!transcript) return;

      const text = `[Voice] ${transcript}`;
      const transcriptMessageId = `voice:${messageId}`;
      ensureReplay(threadId, config);
      logAndRecord(threadId, {
        timestamp: new Date().toISOString(),
        message_id: transcriptMessageId,
        user_id: senderId,
        user_name: userName,
        text: text.substring(0, 500)
      }, config);

      const endpoint = buildEndpoint(threadId, { messageId: transcriptMessageId, threadType });
      const msg = formatMessage({
        chatType: isGroup ? 'group' : 'dm',
        groupName,
        userName,
        text,
        contextMessages: null,
        mediaPath: null,
      });
      sendToC4Queued(threadId, 'zalo-personal', endpoint, msg);
    } catch (err) {
      logVoiceShapeOnce(content, 'transcription failed');
      console.error(`[zalo-personal] Voice transcription failed for ${messageId}: ${err.message}`);
    } finally {
      unlinkQuiet(voicePath);
    }
  });
}

function firstMessageText(content) {
  return typeof content === 'string' ? content : '';
}

async function notifyPairingOwner({ config, userId, userName, firstMessage }) {
  await sendOwnerPairingDm({
    config,
    userId,
    userName,
    firstMessage,
    send: (ownerId, message) => api.sendMessage(message, ownerId, ThreadType.User)
  }).catch((err) => {
    console.warn(`[zalo-personal] Failed to notify owner about pairing request ${userId}: ${err.message}`);
  });
}

async function handleOwnerPairingCommand({ config, senderId, threadId, threadType, text }) {
  const pairingState = loadPairingState();
  const resolved = resolveOwnerPairingCommandForSender(config, senderId, text, pairingState);
  if (!resolved) return false;

  if (resolved.needsUserId || resolved.missing) {
    await api.sendMessage(ownerPairingReplyFor(resolved), threadId, threadType).catch(() => {});
    return true;
  }

  const previousDmAllowFrom = Array.isArray(config.dmAllowFrom) ? [...config.dmAllowFrom] : config.dmAllowFrom;
  const previousPending = { ...(pairingState.pending || {}) };
  const previousDenied = { ...(pairingState.denied || {}) };

  if (!applyOwnerPairingCommand(config, pairingState, resolved)) {
    await api.sendMessage(`No pending request for ${resolved.userId}.`, threadId, threadType).catch(() => {});
    return true;
  }

  if (!saveConfig(config)) {
    config.dmAllowFrom = previousDmAllowFrom;
    pairingState.pending = previousPending;
    pairingState.denied = previousDenied;
    await api.sendMessage('Could not update pairing access. Please try again.', threadId, threadType).catch(() => {});
    return true;
  }
  savePairingState(pairingState);

  await api.sendMessage(ownerPairingReplyFor(resolved), threadId, threadType).catch(() => {});
  if (resolved.action === 'approve') {
    const chatId = resolved.request.chat_id || resolved.userId;
    await api.sendMessage('You can chat with me now.', chatId, ThreadType.User).catch((err) => {
      console.warn(`[zalo-personal] Failed to notify approved pairing user ${resolved.userId}: ${err.message}`);
    });
  }
  return true;
}

async function handleMessage(message) {
  if (message.isSelf) return;
  config = loadConfig();

  const data = message.data;
  const threadId = message.threadId;
  const senderId = data.uidFrom;
  const messageId = data.msgId || data.cliMsgId || `${Date.now()}`;
  const isGroup = message.type === ThreadType.Group;
  const threadType = isGroup ? ThreadType.Group : ThreadType.User;
  const senderKey = `${isGroup ? 'group' : 'dm'}:${threadId}:${senderId}`;
  if (!inboundRateLimiter.allow(senderKey)) {
    console.warn(`[zalo-personal] Rate limited inbound sender ${senderId} in ${threadId}`);
    return;
  }

  const eventUserName = data.dName || String(senderId);

  // Access control
  if (isGroup) {
    if (config.groupPolicy === 'disabled') return;
    if (!isGroupAllowed(config, threadId)) {
      if (isOwner(config, senderId) && isBotMentioned(data)) {
        const groupName = await getGroupName(threadId);
        if (!registerGroup(config, threadId, { name: groupName })) return;
        config = loadConfig();
      } else {
        return;
      }
    }
    if (!isGroupSenderAllowed(config, threadId, senderId)) return;
  } else {
    if (!hasOwner(config)) {
      if (bindOwner(config, senderId, eventUserName)) {
        await api.sendMessage('You are now the admin of this bot.', threadId, threadType).catch(() => {});
      }
      return;
    }
    if (await handleOwnerPairingCommand({
      config,
      senderId,
      threadId,
      threadType,
      text: firstMessageText(data?.content)
    })) {
      return;
    }
    if (!isDmAllowed(config, senderId)) {
      if ((config.dmPolicy || 'owner') === 'pairing') {
        const pairingState = loadPairingState();
        if (getPairingStatus(senderId, pairingState) === 'unknown') {
          const firstMsg = firstMessageText(data?.content);
          markPairingPending({ userId: senderId, userName: eventUserName, chatId: threadId, firstMessage: firstMsg }, pairingState);
          savePairingState(pairingState);
          sendToC4('zalo-personal', 'admin|type:dm-pairing', buildPairingNotification({
            userId: senderId, userName: eventUserName, chatId: threadId, firstMessage: firstMsg
          }));
          await notifyPairingOwner({ config, userId: senderId, userName: eventUserName, firstMessage: firstMsg });
          await api.sendMessage('Thanks! Your request to chat has been sent to the admin for approval.', threadId, threadType).catch(() => {});
        }
        // pending/denied → drop silently (no spam)
      } else {
        await api.sendMessage("Sorry, I'm not available. Please ask my admin for access.", threadId, threadType).catch(() => {});
      }
      return;
    }

    await sendDmWelcomeIfFirstSeen({
      send: (chatId, msg) => api.sendMessage(msg, chatId, threadType),
      userId: senderId,
      chatId: threadId,
      message: config.dmWelcomeMessage,
      seenUsers: seenDmUsers,
    });
  }

  const userName = data.dName || await getUserName(senderId);
  cacheMessage(messageId, data);

  if (api && data.msgId) {
    const receiptMessage = {
      data: { msgId: String(data.msgId), cliMsgId: String(data.cliMsgId || data.msgId) },
      threadId,
      type: threadType
    };
    api.sendDeliveredEvent(false, [receiptMessage], threadType).catch(() => {});
    api.sendSeenEvent([receiptMessage], threadType).catch(() => {});
  }

  // Determine mention and mode for groups
  const mentioned = isGroup ? isBotMentioned(data) : false;
  const groupMode = isGroup ? getGroupMode(config, threadId) : null;

  // Track @mention timestamps for look-back window (attachments after @mention)
  if (isGroup && mentioned) {
    recentMentions.set(`${threadId}:${senderId}`, Date.now());
  }
  const inMentionWindow = isGroup && !mentioned && groupMode === 'mention'
    && recentMentions.has(`${threadId}:${senderId}`)
    && (Date.now() - recentMentions.get(`${threadId}:${senderId}`)) < MENTION_WINDOW_MS;

  // In mention mode: forward @mentioned messages + messages within look-back window
  // In smart mode: always forward but defer downloads when not @mentioned
  const shouldForward = !isGroup || groupMode === 'smart' || mentioned || inMentionWindow;
  const smartNoMention = isGroup && groupMode === 'smart' && !mentioned;
  const shouldDownload = config.features?.download_media !== false && !smartNoMention;

  let { text, mediaPath, mediaMetadata, voiceUrl } = await parseContent(
    data.content,
    { shouldDownload, msgType: data.msgType }
  );
  const isVoice = isVoiceMessageData(data);
  if (isVoice && !voiceUrl) logVoiceShapeOnce(data.content, 'URL not found');

  if (mentioned) text = stripBotMention(text, data);

  // Always log for context history
  const logEntry = {
    timestamp: new Date().toISOString(),
    message_id: messageId,
    user_id: senderId,
    user_name: userName,
    text: text.substring(0, 500)
  };

  ensureReplay(threadId, config);
  logAndRecord(threadId, logEntry, config);

  if (!shouldForward) {
    unlinkQuiet(mediaPath);
    console.log(`[zalo-personal] Group ${threadId} mention-mode: no @mention, logged only`);
    return;
  }

  const endpoint = buildEndpoint(threadId, { messageId, threadType });
  const correlationId = safeId(`${threadId}:${messageId}`);

  if (!smartNoMention) {
    startTyping(threadId, correlationId, threadType);
    if (api && data.msgId) {
      api.addReaction(Reactions.LIKE, {
        data: { msgId: String(data.msgId), cliMsgId: String(data.cliMsgId || data.msgId) },
        threadId,
        type: threadType
      }).then(() => {
        pendingThinking.set(correlationId, {
          msgId: String(data.msgId),
          cliMsgId: String(data.cliMsgId || data.msgId),
          threadId,
          threadType,
          createdAt: Date.now()
        });
      }).catch(() => {});
    }
  }

  // Build C4 message
  let groupName = null;
  let contextMessages = null;

  if (isGroup) {
    groupName = await getGroupName(threadId);
    contextMessages = getHistory(threadId, messageId, config);
  }
  const replyTo = buildReplyTo(data, messageCache);

  // In smart mode without @mention, append metadata instead of file path
  let displayText = text;
  if (smartNoMention && mediaMetadata) {
    displayText = text + '\n' + mediaMetadata;
  }

  const msg = formatMessage({
    chatType: isGroup ? 'group' : 'dm',
    groupName,
    userName,
    text: displayText,
    contextMessages: isGroup ? contextMessages : null,
    mediaPath: smartNoMention ? null : mediaPath,
    smartHint: smartNoMention,
    replyTo
  });

  sendToC4Queued(threadId, 'zalo-personal', endpoint, msg, async (errMsg) => {
    stopTyping(correlationId);
    clearPendingThinking(correlationId);
    await api.sendMessage(errMsg, threadId, threadType).catch(() => {});
  }, async () => {
    stopTyping(correlationId);
    clearPendingThinking(correlationId);
    await api.sendMessage('Sorry, I could not process your message right now. Please try again.', threadId, threadType).catch(() => {});
  });

  if (isVoice && voiceUrl && shouldDownload) {
    scheduleVoiceTranscription({
      voiceUrl,
      content: data.content,
      threadId,
      threadType,
      messageId,
      senderId,
      isGroup,
      groupName,
      userName
    });
  }
}

// ============================================================
// Reaction handler
// ============================================================

async function handleReaction(reaction) {
  if (reaction.isSelf) return;
  config = loadConfig();

  const data = reaction.data;
  const threadId = reaction.threadId;
  const senderId = data?.uidFrom;
  const isGroup = reaction.isGroup;
  if (!threadId || !senderId) return;

  const senderKey = `${isGroup ? 'group' : 'dm'}:${threadId}:${senderId}`;
  if (!inboundRateLimiter.allow(senderKey)) {
    console.warn(`[zalo-personal] Rate limited reaction sender ${senderId} in ${threadId}`);
    return;
  }
  if (!isAuthorizedInboundEvent(threadId, senderId, isGroup)) return;

  const userName = data.dName || await getUserName(senderId);
  const reactionContent = data.content;
  const rIcon = reactionContent?.rIcon || '';
  const isRemoved = rIcon === '' || reactionContent?.rType === -1;

  const text = isRemoved ? '[removed reaction]' : `[reacted ${rIcon}]`;
  const endpoint = buildEndpoint(threadId, {
    messageId: `react:${data.msgId || data.cliMsgId || 'unknown'}:${Date.now()}:${crypto.randomUUID()}`,
    threadType: isGroup ? ThreadType.Group : ThreadType.User,
  });

  const msg = formatMessage({
    chatType: isGroup ? 'group' : 'dm',
    groupName: isGroup ? await getGroupName(threadId) : null,
    userName,
    text,
    contextMessages: null,
    mediaPath: null,
  });

  sendToC4Queued(threadId, 'zalo-personal', endpoint, msg);
}

async function handleUndo(undo) {
  if (undo.isSelf) return;
  config = loadConfig();

  const threadId = getUndoThreadId(undo);
  const senderId = getUndoActorId(undo);
  const isGroup = Boolean(undo.isGroup);
  const threadType = isGroup ? ThreadType.Group : ThreadType.User;
  if (!threadId || !senderId) return;

  const senderKey = `${isGroup ? 'group' : 'dm'}:${threadId}:${senderId}`;
  if (!inboundRateLimiter.allow(senderKey)) {
    console.warn(`[zalo-personal] Rate limited undo sender ${senderId} in ${threadId}`);
    return;
  }
  if (!isAuthorizedInboundEvent(threadId, senderId, isGroup)) return;

  for (const key of getUndoCacheKeys(undo)) messageCache.delete(key);

  const userName = undo.data?.dName || await getUserName(senderId);
  const groupName = isGroup ? await getGroupName(threadId) : null;
  const deletedMessageId = getUndoDeletedMessageId(undo) || `${Date.now()}`;
  const messageId = `undo:${deletedMessageId}`;
  const text = buildUndoAwarenessText({ isGroup, threadName: groupName });

  ensureReplay(threadId, config);
  logAndRecord(threadId, {
    timestamp: new Date().toISOString(),
    message_id: messageId,
    user_id: senderId,
    user_name: userName,
    text
  }, config);

  const endpoint = buildEndpoint(threadId, { messageId, threadType });
  const msg = formatMessage({
    chatType: isGroup ? 'group' : 'dm',
    groupName,
    userName,
    text,
    contextMessages: null,
    mediaPath: null,
  });

  sendToC4Queued(threadId, 'zalo-personal', endpoint, msg);
}

// ============================================================
// Keep-alive
// ============================================================

let keepAliveInterval = null;

function startKeepAlive() {
  keepAliveInterval = setInterval(async () => {
    if (!api || stopped) return;
    try {
      await api.keepAlive();
    } catch (err) {
      console.warn(`[zalo-personal] Keep-alive failed: ${err.message}`);
    }
  }, 60000);
  keepAliveInterval.unref?.();
}

// ============================================================
// Authentication
// ============================================================

function saveCredentials(credentials) {
  const tmp = `${CREDENTIALS_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(credentials, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CREDENTIALS_PATH);
  console.log('[zalo-personal] Credentials saved');
}

function loadCredentials() {
  if (!fs.existsSync(CREDENTIALS_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
  } catch {
    return null;
  }
}

async function authenticate() {
  const zalo = new Zalo({
    selfListen: false,
    checkUpdate: false,
    logging: false
  });

  const saved = loadCredentials();

  if (saved) {
    console.log('[zalo-personal] Attempting login with saved credentials...');
    try {
      api = await zalo.login(saved);
      console.log('[zalo-personal] Logged in with saved credentials');
      return true;
    } catch (err) {
      console.warn(`[zalo-personal] Saved credentials failed: ${err.message}`);
      notifyOwnerSessionExpired(`Saved credentials failed: ${err.message}`);
      console.log('[zalo-personal] Falling back to QR login...');
    }
  }

  // QR code login
  console.log('[zalo-personal] Starting QR code login...');
  const qrPath = path.join(SESSIONS_DIR, 'qr.png');

  try {
    api = await zalo.loginQR({ qrPath }, (event) => {
      switch (event.type) {
        case LoginQRCallbackEventType.QRCodeGenerated:
          event.actions.saveToFile(qrPath).then(() => {
            console.log(`[zalo-personal] QR code saved to: ${qrPath}`);
          }).catch((err) => {
            console.error(`[zalo-personal] Failed to save QR code: ${err.message}`);
          });
          console.log(`[zalo-personal] Scan the QR code with your Zalo mobile app`);
          break;
        case LoginQRCallbackEventType.QRCodeExpired:
          console.log('[zalo-personal] QR code expired, retrying...');
          event.actions.retry();
          break;
        case LoginQRCallbackEventType.QRCodeScanned:
          console.log(`[zalo-personal] QR scanned by: ${event.data.display_name}`);
          break;
        case LoginQRCallbackEventType.QRCodeDeclined:
          console.log('[zalo-personal] QR login declined, retrying...');
          event.actions.retry();
          break;
        case LoginQRCallbackEventType.GotLoginInfo:
          console.log('[zalo-personal] Login info received, saving credentials...');
          saveCredentials({
            imei: event.data.imei,
            cookie: event.data.cookie,
            userAgent: event.data.userAgent
          });
          break;
      }
    });

    console.log('[zalo-personal] QR login successful');
    return true;
  } catch (err) {
    console.error(`[zalo-personal] Login failed: ${err.message}`);
    return false;
  }
}

// ============================================================
// Internal HTTP for recording outgoing + session info
// ============================================================

const INTERNAL_PORT = config.internal_port || 3463;

function timingSafeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  const maxLength = Math.max(aBuf.length, bBuf.length);
  const aPadded = Buffer.alloc(maxLength);
  const bPadded = Buffer.alloc(maxLength);
  aBuf.copy(aPadded);
  bBuf.copy(bPadded);
  return crypto.timingSafeEqual(aPadded, bPadded) && aBuf.length === bBuf.length;
}
let internalServer = null;
let sandboxSendServer = null;

function getOrCreateInternalToken() {
  try {
    if (fs.existsSync(INTERNAL_TOKEN_PATH)) {
      return fs.readFileSync(INTERNAL_TOKEN_PATH, 'utf8').trim();
    }
  } catch {}
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(INTERNAL_TOKEN_PATH, token, { mode: 0o600 });
  return token;
}

function startInternalServer() {
  const internalToken = getOrCreateInternalToken();

  const handleRequest = async (req, res, sandboxSend = false) => {
    const requestUrl = new URL(req.url, 'http://127.0.0.1');
    const requestPath = requestUrl.pathname;

    if (requestPath.startsWith('/internal/')) {
      const token = req.headers['x-internal-token'];
      if (!timingSafeTokenEqual(token, internalToken)) { res.writeHead(403).end('forbidden'); return; }
    }

    if (req.method === 'POST' && requestPath === '/internal/record-outgoing') {
      const chunks = [];
      let size = 0;
      req.on('data', chunk => {
        size += chunk.length;
        if (size > 64 * 1024) { res.writeHead(413).end('payload too large'); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (res.headersSent) return;
        try {
          const { chatId, text } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!chatId || !text) { res.writeHead(400).end('missing fields'); return; }
          logAndRecord(chatId, {
            timestamp: new Date().toISOString(),
            message_id: `bot:${Date.now()}`,
            user_id: 'bot',
            user_name: 'bot',
            text: text.substring(0, 500)
          }, config);
          res.writeHead(200).end('ok');
        } catch { res.writeHead(400).end('bad json'); }
      });
      return;
    }

    if (req.method === 'POST' && requestPath === '/internal/send') {
      const chunks = [];
      let size = 0;
      req.on('data', chunk => {
        size += chunk.length;
        if (size > 256 * 1024) { res.writeHead(413).end('payload too large'); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', async () => {
        if (res.headersSent) return;
        try {
          const { chatId, action } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!chatId || !action) { res.writeHead(400).end('missing fields'); return; }
          if (sandboxSend && !['text', 'attachment', 'voice', 'sendSticker', 'link'].includes(action.type)) {
            res.writeHead(403).end('action not allowed through the sandbox send socket');
            return;
          }
          if (!api) { res.writeHead(503).end('not connected'); return; }

          const threadType = action.threadType === 'group' ? ThreadType.Group : ThreadType.User;
          config = loadConfig();
          if (threadType === ThreadType.Group && !isGroupActionAllowed(config, chatId, action.type)) {
            res.writeHead(403).end(JSON.stringify({
              ok: false,
              error: `action not allowed for group: ${action.type}`
            }));
            return;
          }

          if (action.type === 'text') {
            await sendTextAction(action, chatId, threadType);
            res.writeHead(200).end(JSON.stringify({ ok: true }));
          } else if (action.type === 'attachment' && Object.hasOwn(action, 'attachments')) {
            if (threadType === ThreadType.Group && action.chunks.length
              && !isGroupActionAllowed(config, chatId, 'text')) {
              res.writeHead(403).end(JSON.stringify({ ok: false, error: 'text not allowed for group' }));
              return;
            }
            await sendAttachments({
              action,
              dataDir: DATA_DIR,
              sendText: chunk => sendTextAction(chunk, chatId, threadType),
              sendFile: source => api.sendMessage({ msg: '', attachments: [source] }, chatId, threadType)
            });
            res.writeHead(200).end(JSON.stringify({ ok: true }));
          } else if (action.type === 'attachment') {
            const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
            const STAGING_DIR = path.join(MEDIA_DIR, 'staging');
            fs.mkdirSync(STAGING_DIR, { recursive: true, mode: 0o700 });
            const requested = path.resolve(action.filePath);
            if (!fs.existsSync(requested)) {
              res.writeHead(404).end(JSON.stringify({ ok: false, error: 'file not found' }));
              return;
            }
            const resolved = fs.realpathSync(requested);
            const allowed = [MEDIA_DIR, STAGING_DIR].some(d => resolved.startsWith(d + path.sep));
            if (!allowed) {
              res.writeHead(403).end(JSON.stringify({ ok: false, error: 'path not allowed — must be in component media dir' }));
            } else {
              const stat = fs.statSync(resolved);
              if (!stat.isFile()) {
                res.writeHead(403).end(JSON.stringify({ ok: false, error: 'not a regular file' }));
              } else if (stat.size > MAX_ATTACHMENT_BYTES) {
                res.writeHead(413).end(JSON.stringify({ ok: false, error: `file too large (${(stat.size / 1024 / 1024).toFixed(1)}MB, max 25MB)` }));
              } else {
                await api.sendMessage({ msg: '', attachments: [resolved] }, chatId, threadType);
                res.writeHead(200).end(JSON.stringify({ ok: true }));
              }
            }
          } else if (action.type === 'reaction') {
            const reactionMap = {
              'heart': Reactions.HEART, '❤️': Reactions.HEART, '❤': Reactions.HEART,
              'like': Reactions.LIKE, '👍': Reactions.LIKE,
              'haha': Reactions.HAHA, '😆': Reactions.HAHA,
              'wow': Reactions.WOW, '😮': Reactions.WOW,
              'cry': Reactions.CRY, '😢': Reactions.CRY,
              'angry': Reactions.ANGRY, '😠': Reactions.ANGRY,
            };
            const icon = reactionMap[(action.icon || '').toLowerCase()] || reactionMap[action.icon] || Reactions.HEART;
            await api.addReaction(icon, { data: { msgId: action.msgId, cliMsgId: action.cliMsgId }, threadId: chatId, type: threadType });
            res.writeHead(200).end(JSON.stringify({ ok: true }));
          } else if (action.type === 'seen') {
            await api.sendSeenEvent(action.messages, threadType);
            res.writeHead(200).end(JSON.stringify({ ok: true }));
          } else if (action.type === 'delivered') {
            await api.sendDeliveredEvent(action.isSeen || false, action.messages, threadType);
            res.writeHead(200).end(JSON.stringify({ ok: true }));
          } else if (action.type === 'link') {
            await api.sendLink({ link: action.url, msg: action.title || '' }, chatId, threadType);
            res.writeHead(200).end(JSON.stringify({ ok: true }));
          } else if (action.type === 'voice') {
            if (!(await validatePublicHttpsUrl(action.voiceUrl))) {
              res.writeHead(400).end(JSON.stringify({ ok: false, error: 'invalid voice URL' }));
              return;
            }
            await api.sendVoice({ voiceUrl: action.voiceUrl }, chatId, threadType);
            res.writeHead(200).end(JSON.stringify({ ok: true }));
          } else if (action.type === 'fetchAccountInfo') {
            const info = await api.fetchAccountInfo();
            res.writeHead(200).end(JSON.stringify({ ok: true, data: info }));
          } else if (action.type === 'getAllFriends') {
            const friends = await api.getAllFriends();
            res.writeHead(200).end(JSON.stringify({ ok: true, data: friends }));
          } else if (action.type === 'getAllGroups') {
            const groups = await api.getAllGroups();
            res.writeHead(200).end(JSON.stringify({ ok: true, data: groups }));
          } else if (action.type === 'getGroupInfo') {
            const info = await api.getGroupInfo(action.groupIds || [chatId]);
            res.writeHead(200).end(JSON.stringify({ ok: true, data: info }));
          } else if (action.type === 'getGroupMembersInfo') {
            const info = await api.getGroupMembersInfo(action.memberIds);
            res.writeHead(200).end(JSON.stringify({ ok: true, data: info }));
          } else if (action.type === 'sendSticker') {
            await api.sendSticker(
              { id: action.stickerId, cateId: action.cateId, type: action.stickerType || 2 },
              chatId, threadType
            );
            res.writeHead(200).end(JSON.stringify({ ok: true }));
          } else if (action.type === 'searchSticker') {
            const result = await api.searchSticker(action.keyword || 'hello');
            res.writeHead(200).end(JSON.stringify({ ok: true, data: result }));
          } else if (action.type === 'getStickers') {
            const result = await api.getStickers(action.stickerType || 7);
            res.writeHead(200).end(JSON.stringify({ ok: true, data: result }));
          } else {
            res.writeHead(400).end('unknown action type');
          }
        } catch (err) {
          res.writeHead(500).end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (req.method === 'POST' && requestPath === '/internal/clear-thinking') {
      const chunks = [];
      let size = 0;
      req.on('data', chunk => {
        size += chunk.length;
        if (size > 4096) { res.writeHead(413).end('payload too large'); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', async () => {
        if (res.headersSent) return;
        try {
          const { correlationId } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          clearPendingThinking(correlationId);
          res.writeHead(200).end(JSON.stringify({ ok: true }));
        } catch { res.writeHead(400).end('bad json'); }
      });
      return;
    }

    if (req.method === 'GET' && requestPath === '/internal/group-info') {
      res.setHeader('Content-Type', 'application/json');
      const threadId = String(requestUrl.searchParams.get('threadId') || '').trim();
      if (!threadId) {
        res.writeHead(400).end(JSON.stringify({ ok: false, error: 'missing threadId' }));
        return;
      }
      if (!api) {
        res.writeHead(503).end(JSON.stringify({ ok: false, error: 'not connected' }));
        return;
      }
      try {
        const summary = await getGroupMembers(api, threadId, { cache: groupMembersCache })
          || { names: [], total: 0, capped: false };
        res.writeHead(200).end(JSON.stringify({
          ok: true,
          threadId,
          names: summary.names,
          total: summary.total,
          ...(summary.capped ? { capped: true } : {})
        }));
      } catch (err) {
        res.writeHead(500).end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'GET' && requestPath === '/internal/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        connected: !!api && wsHealthy,
        wsHealthy,
        disconnectedSince,
        ownId,
        uptime: process.uptime()
      }));
      return;
    }

    if (req.method === 'GET' && requestPath === '/internal/qr') {
      const qrPath = path.join(SESSIONS_DIR, 'qr.png');
      if (fs.existsSync(qrPath)) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        fs.createReadStream(qrPath).pipe(res);
      } else {
        res.writeHead(404).end('no qr');
      }
      return;
    }

    res.writeHead(404).end();
  };

  internalServer = http.createServer(handleRequest);
  internalServer.once('listening', () => {
    // The loopback listener is outside the sandbox's network namespace.
    try {
      if (fs.lstatSync(SEND_SOCKET, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(SEND_SOCKET);
    } catch (err) {
      console.error(`[zalo-personal] Could not clear stale send socket: ${err.message}`);
      return;
    }
    sandboxSendServer = http.createServer((req, res) => {
      if (req.method === 'POST' && ['/internal/send', '/internal/record-outgoing', '/internal/clear-thinking'].includes(req.url)) {
        handleRequest(req, res, true);
      } else {
        res.writeHead(404).end();
      }
    });
    sandboxSendServer.on('error', err => {
      console.error(`[zalo-personal] Sandbox send socket failed: ${err.message}`);
    });
    sandboxSendServer.listen(SEND_SOCKET);
  });
  let portRetries = 0;
  internalServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      portRetries++;
      if (portRetries > 3) {
        console.error(`[zalo-personal] Port ${INTERNAL_PORT} still in use after ${portRetries} attempts, exiting`);
        process.exit(1);
      }
      console.error(`[zalo-personal] Port ${INTERNAL_PORT} in use, retry ${portRetries}/3 in 3s`);
      setTimeout(() => internalServer.listen(INTERNAL_PORT, '127.0.0.1'), 3000);
    }
  });

  internalServer.listen(INTERNAL_PORT, '127.0.0.1', () => {
    console.log(`[zalo-personal] Internal server on 127.0.0.1:${INTERNAL_PORT}`);
  });
}

// ============================================================
// Cleanup: media + log rotation
// ============================================================

const MEDIA_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOGS_DIR = path.join(DATA_DIR, 'logs');

function runCleanup() {
  try {
    cleanupMediaTree(MEDIA_DIR, MEDIA_MAX_AGE_MS);
  } catch {}
  try {
    for (const file of fs.readdirSync(LOGS_DIR)) {
      if (!file.endsWith('.jsonl')) continue;
      try {
        const fp = path.join(LOGS_DIR, file);
        const result = truncateLogFileAtomic(fp, {
          maxBytes: LOG_MAX_BYTES,
          keepBytes: 1024 * 1024,
        });
        if (result.truncated) {
          console.log(`[zalo-personal] Truncated log ${file}: ${(result.oldSize / 1024).toFixed(0)}KB → ${(result.newSize / 1024).toFixed(0)}KB`);
        }
      } catch {}
    }
  } catch {}
}

const cleanupInterval = setInterval(runCleanup, 6 * 60 * 60 * 1000);
cleanupInterval.unref?.();
runCleanup();

// ============================================================
// Main
// ============================================================

async function main() {
  console.log(`[zalo-personal] Starting zylos-zalo-personal v${VERSION}...`);
  console.log(`[zalo-personal] Data directory: ${DATA_DIR}`);

  if (!config.enabled) {
    console.log('[zalo-personal] Component disabled in config, exiting.');
    process.exit(0);
  }

  startInternalServer();

  const loggedIn = await authenticate();
  if (!loggedIn) {
    console.error('[zalo-personal] Authentication failed. Set up credentials and restart.');
    process.exit(1);
  }

  try {
    ownId = api.getOwnId();
    console.log(`[zalo-personal] Logged in as: ${ownId}`);
  } catch {
    console.log('[zalo-personal] Could not get own ID');
  }

  // Set up listener
  api.listener.on('message', (message) => {
    handleMessage(message).catch(err => {
      console.error(`[zalo-personal] Message handler error: ${err.message}`);
    });
  });

  api.listener.on('reaction', (reaction) => {
    handleReaction(reaction).catch(err => {
      console.error(`[zalo-personal] Reaction handler error: ${err.message}`);
    });
  });

  api.listener.on('undo', (undo) => {
    handleUndo(undo).catch(err => {
      console.error(`[zalo-personal] Undo handler error: ${err.message}`);
    });
  });

  api.listener.on('error', (error) => {
    console.error(`[zalo-personal] Listener error:`, error);
  });

  api.listener.on('connected', () => {
    console.log('[zalo-personal] WebSocket connected');
    wsHealthy = true;
    disconnectedSince = null;
    clearDisconnectAlert();
  });

  api.listener.on('closed', (code, reason) => {
    console.log(`[zalo-personal] WebSocket closed: ${code} ${reason}`);
    wsHealthy = false;
    if (!disconnectedSince) disconnectedSince = new Date().toISOString();
    scheduleDisconnectAlert(code, reason);
    if (!stopped && code !== 1000) {
      console.log('[zalo-personal] Will auto-restart via PM2');
    }
  });

  api.listener.start({ retryOnClose: true });
  console.log('[zalo-personal] Listener started');

  startKeepAlive();
  console.log('[zalo-personal] Keep-alive started');
}

function shutdown() {
  console.log('[zalo-personal] Shutting down...');
  stopped = true;

  clearInterval(typingPollInterval);
  clearInterval(cleanupInterval);
  if (typingWatcher) typingWatcher.close();
  if (keepAliveInterval) clearInterval(keepAliveInterval);
  clearDisconnectAlert();
  for (const timer of c4RetryTimers) clearTimeout(timer);
  c4RetryTimers.clear();

  for (const [, state] of activeTyping) {
    clearInterval(state.interval);
    clearTimeout(state.timeout);
  }
  activeTyping.clear();

  if (api?.listener) api.listener.stop();
  if (internalServer) internalServer.close();
  if (sandboxSendServer) sandboxSendServer.close();

  setTimeout(() => process.exit(0), 1000);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch(err => {
  console.error('[zalo-personal] Fatal error:', err);
  process.exit(1);
});
