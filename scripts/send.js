#!/usr/bin/env node
/**
 * C4 send interface for zylos-zalo-personal
 *
 * Usage:
 *   echo "message" | node scripts/send.js <endpoint_id>
 *   echo "[MEDIA:image]/path/to/image.png" | node scripts/send.js <endpoint_id>
 *   echo "[MEDIA:file]/path/to/file.pdf" | node scripts/send.js <endpoint_id>
 *   echo "[MEDIA:voice]https://host/clip.aac" | node scripts/send.js <endpoint_id>
 *   echo "[MEDIA:sticker]<stickerId>[:<cateId>]" | node scripts/send.js <endpoint_id>
 *   echo "[LINK]https://host/page[|Title]" | node scripts/send.js <endpoint_id>
 *   echo "[SKIP]" | node scripts/send.js <endpoint_id>
 *
 * Reads message from stdin (preferred) or as CLI argument.
 * Uses zca-js API via the running service's internal endpoint.
 *
 * NOTE: Because zca-js requires an active authenticated session, this script
 * communicates with the running service via its internal HTTP API rather than
 * directly calling zca-js.
 */

import fs from 'fs';
import http from 'node:http';
import path from 'path';
import { loadConfig, DATA_DIR, SEND_SOCKET } from '../src/lib/config.js';
import { safeId } from '../src/lib/ids.js';
import { parseMarkdownStyles, splitStyledMessage } from '../src/lib/markdown-styles.js';
import { readSendInput } from '../src/lib/outbound-attachments.js';

const MAX_LENGTH = 2000;

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) { resolve(''); return; }
    let data = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(data);
    }, 5000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function parseEndpoint(raw) {
  const result = { chatId: null, msg: null, req: null, type: 'dm' };
  const parts = raw.split('|');
  result.chatId = parts[0];
  for (const p of parts.slice(1)) {
    const [key, ...rest] = p.split(':');
    result[key] = rest.join(':');
  }
  return result;
}

function markTypingDone(correlationId) {
  if (!correlationId) return;
  try {
    const typingDir = path.join(DATA_DIR, 'typing');
    fs.mkdirSync(typingDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(typingDir, `${safeId(correlationId)}.done`), String(Date.now()), { mode: 0o600 });
  } catch {}
}

const config = loadConfig();
const internalPort = config.internal_port || 3463;
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const TOKEN_PATH = path.join(SESSIONS_DIR, '.internal-token');
let internalToken;
try {
  internalToken = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
} catch {
  console.error('[zalo-personal] Cannot read internal token — is the service running?');
  process.exit(1);
}

function postToService(route, payload, timeout) {
  const body = JSON.stringify(payload);
  const address = process.env.ZYLOS_DIR === '/zylos'
    ? { socketPath: SEND_SOCKET }
    : { hostname: '127.0.0.1', port: internalPort };
  return new Promise((resolve, reject) => {
    const request = http.request({
      ...address,
      path: route,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'X-Internal-Token': internalToken
      },
      signal: AbortSignal.timeout(timeout)
    }, response => {
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode >= 200 && response.statusCode < 300) resolve();
        else reject(new Error(`Service returned ${response.statusCode}`));
      });
      response.resume();
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function recordOutgoing(chatId, text) {
  try {
    await postToService('/internal/record-outgoing', { chatId, text: text.substring(0, 500) }, 5000);
  } catch {}
}

function sendViaService(chatId, action, timeout = 30000) {
  return postToService('/internal/send', { chatId, action }, timeout);
}

async function clearThinking(correlationId) {
  if (!correlationId) return;
  try {
    await postToService('/internal/clear-thinking', { correlationId }, 5000);
  } catch {}
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function textChunks(message) {
  const textMode = String(config.message?.textMode || 'markdown').trim().toLowerCase();
  const styled = textMode === 'plain'
    ? { text: message, styles: [] }
    : parseMarkdownStyles(message);
  return splitStyledMessage(styled.text, styled.styles, MAX_LENGTH);
}

async function main() {
  const { endpoint, message, attachments } = readSendInput(process.argv.slice(2), await readStdin());

  if (!message && !attachments) {
    console.error('Error: no message provided');
    process.exit(1);
  }

  const parsed = parseEndpoint(endpoint);
  const chatId = parsed.chatId;
  const correlationId = parsed.req || null;
  const threadType = parsed.type === 'group' ? 'group' : 'dm';

  if (!chatId) {
    console.error('Error: invalid endpoint (missing chatId)');
    process.exit(1);
  }

  try {
    if (attachments) {
      const chunks = textChunks(message);
      await clearThinking(correlationId);
      await sendViaService(chatId, {
        type: 'attachment', attachments, chunks, quote: parsed.msg, threadType
      }, 30000 * (attachments.length + chunks.length));
      markTypingDone(correlationId);
      if (chunks.length) await recordOutgoing(chatId, message);
      for (const { kind, name } of attachments) {
        await recordOutgoing(chatId, kind === 'image' ? '[sent a photo]' : `[sent a file: ${name}]`);
      }
      console.log('Attachments sent successfully');
      return;
    }

    if (message.trim() === '[SKIP]') {
      await clearThinking(correlationId);
      markTypingDone(correlationId);
      console.log('Skipped (smart mode)');
      return;
    }

    if (message.startsWith('[MEDIA:image]') || message.startsWith('[MEDIA:file]')) {
      const isImage = message.startsWith('[MEDIA:image]');
      const prefix = isImage ? '[MEDIA:image]' : '[MEDIA:file]';
      const filePath = message.substring(prefix.length);
      if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);

      await clearThinking(correlationId);
      const staged = filePath.startsWith('/zylos/data/.c4-outbound/');
      await sendViaService(chatId, {
        type: 'attachment',
        ...(staged ? {
          attachments: [{ kind: isImage ? 'image' : 'file', path: filePath, name: path.basename(filePath) }],
          chunks: []
        } : { filePath }),
        threadType
      });

      markTypingDone(correlationId);
      await recordOutgoing(chatId, isImage ? '[sent a photo]' : `[sent a file: ${path.basename(filePath)}]`);
      console.log(`${isImage ? 'Photo' : 'File'} sent successfully`);
      return;
    }

    if (message.startsWith('[MEDIA:voice]')) {
      const voiceUrl = message.substring('[MEDIA:voice]'.length).trim();
      if (!/^https?:\/\//i.test(voiceUrl)) throw new Error('Voice send requires a public HTTP(S) URL');
      await clearThinking(correlationId);
      await sendViaService(chatId, { type: 'voice', voiceUrl, threadType });
      markTypingDone(correlationId);
      await recordOutgoing(chatId, '[sent a voice message]');
      console.log('Voice sent successfully');
      return;
    }

    if (message.startsWith('[MEDIA:sticker]')) {
      const raw = message.substring('[MEDIA:sticker]'.length).trim();
      const [stickerId, cateId] = raw.split(':');
      if (!stickerId) throw new Error('Sticker requires an id: [MEDIA:sticker]<stickerId>[:<cateId>]');
      await clearThinking(correlationId);
      await sendViaService(chatId, { type: 'sendSticker', stickerId, cateId: cateId || undefined, threadType });
      markTypingDone(correlationId);
      await recordOutgoing(chatId, '[sent a sticker]');
      console.log('Sticker sent successfully');
      return;
    }

    if (message.startsWith('[LINK]')) {
      const raw = message.substring('[LINK]'.length).trim();
      const pipe = raw.indexOf('|');
      const link = (pipe === -1 ? raw : raw.slice(0, pipe)).trim();
      const title = pipe === -1 ? '' : raw.slice(pipe + 1).trim();
      if (!/^https?:\/\//i.test(link)) throw new Error('Link send requires a public HTTP(S) URL');
      await clearThinking(correlationId);
      await sendViaService(chatId, { type: 'link', url: link, title, threadType });
      markTypingDone(correlationId);
      await recordOutgoing(chatId, '[sent a link]');
      console.log('Link sent successfully');
      return;
    }

    // Text message
    await clearThinking(correlationId);
    const chunks = textChunks(message);

    for (let i = 0; i < chunks.length; i++) {
      await sendViaService(chatId, {
        type: 'text',
        text: chunks[i].text,
        styles: chunks[i].styles,
        threadType,
        quote: (i === 0) ? parsed.msg : null
      });
      console.log(`Sent chunk ${i + 1}/${chunks.length}`);
      if (i < chunks.length - 1) await sleep(500);
    }

    markTypingDone(correlationId);
    await recordOutgoing(chatId, message);
    console.log('Message sent successfully');
  } catch (err) {
    await clearThinking(correlationId);
    markTypingDone(correlationId);
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
