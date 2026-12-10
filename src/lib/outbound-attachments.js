import path from 'node:path';

const PACKET_FIELDS = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content'];
const STAGED_PATH = /^\/zylos\/data\/\.c4-outbound\/([a-f0-9]{32})\/([^/]+)$/u;

function validId(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0;
  return typeof id === 'string' && /^[1-9][0-9]{0,18}$/u.test(id)
    && BigInt(id) <= 9223372036854775807n;
}

export function validateAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length < 1 || attachments.length > 10) {
    throw new Error('Expected 1 to 10 attachments');
  }
  for (const entry of attachments) {
    if (!entry || Object.keys(entry).length !== 3 || !['image', 'file'].includes(entry.kind)
      || typeof entry.path !== 'string' || !path.isAbsolute(entry.path) || /[\0\r\n]/u.test(entry.path)
      || entry.path.slice(1).split('/').some(segment => !segment || segment === '.' || segment === '..')
      || typeof entry.name !== 'string' || !entry.name || entry.name === '.' || entry.name === '..'
      || /[/\0\r\n]/u.test(entry.name)) {
      throw new Error('Invalid attachment kind, path or name');
    }
  }
}

export function readSendInput(args, stdin) {
  // Core uses zero arguments for packets. With an endpoint, stdin is always legacy text.
  if (args.length) return { endpoint: args[0], message: stdin.trim() || args.slice(1).join(' ') };

  const packet = JSON.parse(stdin);
  if (!packet || PACKET_FIELDS.some(field => !Object.hasOwn(packet, field))
    || Object.keys(packet).some(field => field !== 'attachments' && !PACKET_FIELDS.includes(field))
    || packet.version !== 1 || !validId(packet.c4_id) || packet.channel !== 'zalo-personal'
    || typeof packet.endpoint_id !== 'string' || typeof packet.session_group !== 'string'
    || typeof packet.content !== 'string') {
    throw new Error('Invalid Zalo Personal delivery packet');
  }
  if (Object.hasOwn(packet, 'attachments')) validateAttachments(packet.attachments);
  return { endpoint: packet.endpoint_id, message: packet.content, attachments: packet.attachments };
}

export function attachmentSource(attachment, dataDir, hostRoots) {
  if (!attachment.path.startsWith('/zylos/data/.c4-outbound/')) {
    return { file: attachment.path, roots: hostRoots };
  }
  const match = STAGED_PATH.exec(attachment.path);
  if (!match || match[2] !== attachment.name) throw new Error('Invalid staged attachment path');
  const stagedRoot = path.join(dataDir, '.c4-outbound');
  return { file: path.join(stagedRoot, match[1], match[2]), roots: [stagedRoot] };
}
