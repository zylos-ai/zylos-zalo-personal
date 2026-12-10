import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const scriptPath = path.resolve('scripts/send.js');

describe('send.js textMode', () => {
  let tmpHome;
  let dataDir;
  let server;
  let port;
  let actions;
  let origHome;
  let records;
  let cleared;

  beforeEach(async () => {
    origHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-send-mode-'));
    dataDir = path.join(tmpHome, 'zylos/components/zalo-personal');
    const sessionsDir = path.join(dataDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, '.internal-token'), 'test-token', { mode: 0o600 });
    actions = [];
    records = [];
    cleared = [];

    server = http.createServer((req, res) => {
      if (req.headers['x-internal-token'] !== 'test-token') {
        res.writeHead(403).end('forbidden');
        return;
      }

      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        if (req.url === '/internal/send') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          actions.push(body.action);
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === '/internal/clear-thinking') {
          cleared.push(JSON.parse(Buffer.concat(chunks)).correlationId);
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === '/internal/record-outgoing') {
          records.push(JSON.parse(Buffer.concat(chunks)).text);
          res.writeHead(200).end('ok');
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    process.env.HOME = tmpHome;
  });

  afterEach(async () => {
    process.env.HOME = origHome;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  async function runSend(textMode, { args = ['chat-1|type:dm|req:req-1'],
    stdin = 'Hello **bold**', sandbox = false } = {}) {
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      internal_port: port,
      message: { textMode }
    }));
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [scriptPath, ...args], {
        env: {
          ...process.env,
          HOME: tmpHome,
          ZYLOS_DIR: sandbox ? '/zylos' : '',
          ZYLOS_DATA_DIR: sandbox ? dataDir : ''
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', code => {
        if (code === 0) resolve();
        else reject(new Error(stderr || `send.js exited ${code}`));
      });
      child.stdin.end(stdin);
    });
    return actions.at(-1);
  }

  it('parses markdown by default', async () => {
    const action = await runSend('markdown');

    assert.equal(action.text, 'Hello bold');
    assert.deepEqual(action.styles, [{ start: 6, len: 4, st: 'b' }]);
  });

  it('honors plain mode as markdown opt-out', async () => {
    const action = await runSend('plain');

    assert.equal(action.text, 'Hello **bold**');
    assert.deepEqual(action.styles, []);
  });

  const packet = (content, attachments) => JSON.stringify({
    version: 1, c4_id: 1, channel: 'zalo-personal', endpoint_id: 'chat-1|type:dm|req:req-1',
    session_group: 'origin', content, attachments
  });

  it('keeps JSON-looking and brace-prefixed input as text with a legacy endpoint', async () => {
    const stdin = packet('looks like a packet');
    assert.equal((await runSend('plain', { stdin })).text, stdin);
    assert.equal((await runSend('plain', { stdin: '{ ordinary text' })).text, '{ ordinary text');
    assert.equal((await runSend('plain', { args: ['chat-1', 'argv text'], stdin: '' })).text, 'argv text');
  });

  it('handles a normal packet without attachments and rejects invalid packet input', async () => {
    assert.equal((await runSend('plain', { args: [], stdin: packet('Hello') })).text, 'Hello');
    await assert.rejects(runSend('plain', { args: [], stdin: '{ ordinary text' }));
    await assert.rejects(runSend('plain', { args: [], stdin: packet('Hello', []) }), /1 to 10 attachments/);
    assert.equal(actions.length, 1);
  });

  it('passes staged paths through the authenticated Unix socket and finishes typing for files-only packets', async () => {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => server.listen(path.join(dataDir, 'sessions/send.sock'), resolve));
    const files = [{ kind: 'file', path: `/zylos/data/.c4-outbound/${'a'.repeat(32)}/report.pdf`, name: 'report.pdf' }];
    const action = await runSend('plain', { args: [], stdin: packet('', files), sandbox: true });
    assert.deepEqual(action, { type: 'attachment', attachments: files, chunks: [], quote: null, threadType: 'dm' });
    assert.deepEqual(cleared, ['req-1']);
    assert.deepEqual(records, ['[sent a file: report.pdf]']);
    assert.equal(fs.existsSync(path.join(dataDir, 'typing/req-1.done')), true);
  });
});
