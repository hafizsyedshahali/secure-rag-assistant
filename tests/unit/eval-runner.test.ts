// The eval runner itself (eval/run-eval.mjs): an early stop must never read as a pass.
// A local mock of /api/chat stands in for the app, so no model, provider or Redis is called.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { ANSWERS } from '../../lib/rag/config.ts';

const RUNNER = fileURLToPath(new URL('../../eval/run-eval.mjs', import.meta.url));
const CASES = ['n07', 'n15', 'n25'];

/** Mock chat route: warm-up and the first case answer 200; from `busyFrom` on, every case is "busy". */
function mockChat(busyFrom: number): Promise<{ server: Server; url: string }> {
  let cases = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { question } = JSON.parse(body) as { question: string };
      if (question === 'tell me more') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end(`${JSON.stringify({ t: 'delta', v: ANSWERS.clarify })}\n${JSON.stringify({ t: 'done' })}\n`);
        return;
      }
      cases++;
      if (cases >= busyFrom) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'busy', message: ANSWERS.busy }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(`${JSON.stringify({ t: 'delta', v: 'A mock answer.' })}\n${JSON.stringify({ t: 'done' })}\n`);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    }),
  );
}

function runEval(url: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [RUNNER, `--url=${url}/api/chat`, `--origin=${url}`, '--provider=compat', `--id=${CASES.join(',')}`, '--delay=0', '--no-save'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

describe('eval runner: early stop', () => {
  let busy: { server: Server; url: string };
  let healthy: { server: Server; url: string };
  before(async () => {
    busy = await mockChat(2); // first case answers, the second is "busy"
    healthy = await mockChat(Infinity);
  });
  after(() => {
    busy.server.close();
    healthy.server.close();
  });

  it('a "busy" stop prints INCOMPLETE with the cases that did not run and exits 1', async () => {
    const { code, out } = await runEval(busy.url);
    assert.match(out, /STOPPED at n15: the server reported "busy"/);
    assert.match(out, /^INCOMPLETE: 1 of 3 case\(s\) ran; not run: n15,n25$/m);
    assert.match(out, /does not count as a pass/);
    assert.equal(code, 1);
  });

  it('a run that reaches every case prints no INCOMPLETE line and exits 0', async () => {
    const { code, out } = await runEval(healthy.url);
    assert.doesNotMatch(out, /INCOMPLETE|STOPPED/);
    assert.match(out, /^PASS|^FAIL/m);
    assert.equal(code, 0);
  });
});
