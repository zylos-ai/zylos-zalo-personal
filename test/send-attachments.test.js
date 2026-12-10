import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { sendAttachments } from '../src/lib/send-attachments.js';

test('host and sandbox files are opened before sending ordered Zalo messages', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zalo-send-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'components/zalo-personal');
  const workspace = path.join(root, 'workspace');
  const stageId = 'a'.repeat(32);
  const stageDir = path.join(dataDir, '.c4-outbound', stageId);
  await mkdir(stageDir, { recursive: true });
  await mkdir(workspace);
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ2sAAAAASUVORK5CYII=', 'base64');
  const hostImage = path.join(workspace, 'host.png');
  const stagedFile = path.join(stageDir, 'report.pdf');
  await writeFile(hostImage, image);
  await writeFile(stagedFile, 'sample data');

  const calls = [];
  const mediaPolicy = {
    hostRoots: [workspace],
    async openMediaSource(file, roots) {
      assert.ok(roots.some(rootDir => file.startsWith(rootDir + path.sep)));
      calls.push(['open', file]);
      const handle = await open(file);
      return { handle, stat: await handle.stat() };
    }
  };
  const action = {
    chunks: [{ text: 'hello', styles: [] }],
    quote: '123',
    attachments: [
      { kind: 'image', path: hostImage, name: 'alias.png' },
      { kind: 'file', path: `/zylos/data/.c4-outbound/${stageId}/report.pdf`, name: 'report.pdf' }
    ]
  };
  const run = () => sendAttachments({
    action, dataDir, mediaPolicy,
    sendText: chunk => calls.push(['text', chunk.text, chunk.quote]),
    sendFile: source => calls.push(['upload', source.filename, source.data.length, source.metadata.width])
  });
  await run();
  assert.deepEqual(calls, [
    ['open', hostImage], ['open', stagedFile], ['text', 'hello', '123'],
    ['upload', 'alias.png', image.length, 1], ['upload', 'report.pdf', 11, undefined]
  ]);

  calls.length = 0;
  action.attachments[1].name = 'wrong.pdf';
  await assert.rejects(run(), /Invalid staged attachment path/);
  assert.deepEqual(calls, [['open', hostImage]]);

  calls.length = 0;
  action.attachments[1] = { kind: 'file', path: path.join(workspace, 'missing.pdf'), name: 'missing.pdf' };
  await assert.rejects(run(), { code: 'ENOENT' });
  assert.deepEqual(calls, [['open', hostImage], ['open', action.attachments[1].path]]);
});
