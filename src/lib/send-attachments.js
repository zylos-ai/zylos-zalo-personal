import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { imageSize } from 'image-size';
import { attachmentSource, validateAttachments } from './outbound-attachments.js';

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

async function loadMediaPolicy(dataDir) {
  const root = path.resolve(dataDir, '../..');
  const { mediaSourceRoots, openMediaSource } = await import(pathToFileURL(
    path.join(root, '.claude/skills/comm-bridge/scripts/c4-outbound-media.js')
  ).href);
  return { hostRoots: mediaSourceRoots(root), openMediaSource };
}

async function readAttachment({ handle, size, attachment }) {
  const data = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(data, offset, size - offset, offset);
    if (!bytesRead) throw new Error('Attachment changed size while reading');
    offset += bytesRead;
  }
  const { name } = attachment;
  const sdkTreatsAsImage = IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase());
  const metadata = sdkTreatsAsImage ? { ...imageSize(data), totalSize: size } : { totalSize: size };
  return { data, filename: name, metadata };
}

export async function sendAttachments({ action, dataDir, sendText, sendFile, mediaPolicy }) {
  validateAttachments(action.attachments);
  const { hostRoots, openMediaSource } = mediaPolicy ?? await loadMediaPolicy(dataDir);
  const opened = [];
  try {
    for (const attachment of action.attachments) {
      if (attachment.kind === 'file' && IMAGE_EXTENSIONS.has(path.extname(attachment.name).toLowerCase())) {
        throw new Error('Zalo cannot send a file with an image extension as a generic file');
      }
      const { file, roots } = attachmentSource(attachment, dataDir, hostRoots);
      const { handle, stat } = await openMediaSource(file, roots);
      opened.push({ handle, size: stat.size, attachment });
      if (!stat.size || stat.size > MAX_ATTACHMENT_BYTES) throw new Error('Attachment size must be between 1 byte and 25 MB');
    }
    for (let i = 0; i < action.chunks.length; i++) {
      const { text, styles } = action.chunks[i];
      await sendText({ text, styles, quote: i === 0 ? action.quote : null });
    }
    for (const entry of opened) {
      await sendFile(await readAttachment(entry));
    }
  } finally {
    await Promise.allSettled(opened.map(({ handle }) => handle.close()));
  }
}
