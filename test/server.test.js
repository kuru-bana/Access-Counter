const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const {
  createApp,
  createCounterService,
  todayJst,
  mergeData,
  dataFromBackup,
} = require('../server.js');

function tmpDataFile(initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-counter-'));
  const file = path.join(dir, 'counter.json');
  if (initial !== undefined) fs.writeFileSync(file, JSON.stringify(initial));
  return file;
}

// GitHub Contents API のスタブ。GET/PUT を記録し、PUT された内容を保持する。
function stubGitHub(initialPayload) {
  const state = {
    payload: initialPayload ?? null,
    sha: initialPayload ? 'sha-initial' : null,
    requests: [],
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      state.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET') {
        if (!state.payload) {
          res.statusCode = 404;
          return res.end(JSON.stringify({ message: 'Not Found' }));
        }
        return res.end(JSON.stringify({
          sha: state.sha,
          content: Buffer.from(JSON.stringify(state.payload)).toString('base64'),
        }));
      }
      if (req.method === 'PUT') {
        if (state.sha && body.sha !== state.sha) {
          res.statusCode = 422;
          return res.end(JSON.stringify({ message: 'sha mismatch' }));
        }
        state.payload = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
        state.sha = `sha-${state.requests.length}`;
        res.statusCode = 200;
        return res.end(JSON.stringify({ content: { sha: state.sha } }));
      }
      res.statusCode = 405;
      return res.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        state,
        base: `http://127.0.0.1:${server.address().port}`,
        close: () => server.close(),
      });
    });
  });
}

function serviceWith(github, overrides = {}) {
  return createCounterService({
    dataFile: tmpDataFile({ count: 0, daily: {} }),
    githubApiBase: github.base,
    githubPat: 'test-pat',
    backupDebounceMs: 60 * 1000,
    backupRetryDelaysMs: [1, 1],
    ...overrides,
  });
}

test('todayJst はUTCではなくJSTの日付を返す', () => {
  // 2026-12-17T15:30:00Z = JST 2026-12-18 00:30
  assert.equal(todayJst(new Date('2026-12-17T15:30:00Z')), '2026-12-18');
  assert.equal(todayJst(new Date('2026-12-17T14:59:00Z')), '2026-12-17');
});

test('mergeData は大きい方を採用し、値が後退しない', () => {
  const merged = mergeData(
    { count: 3, daily: { '2026-12-17': 3 } },
    { count: 7300, daily: { '2026-12-16': 500, '2026-12-17': 783 } },
  );
  assert.equal(merged.count, 7300);
  assert.deepEqual(merged.daily, { '2026-12-16': 500, '2026-12-17': 783 });
});

test('dataFromBackup は旧形式 [] を無視する', () => {
  assert.equal(dataFromBackup([]), null);
  assert.deepEqual(
    dataFromBackup({ total: 10, history: { '2026-12-17': 2 } }),
    { count: 10, daily: { '2026-12-17': 2 } },
  );
});

test('起動時復元: ローカルが0でもGitHub側の値を引き継ぐ', async () => {
  const github = await stubGitHub({
    total: 7300, last_updated: '2026-12-17', today: 783,
    history: { '2026-12-17': 783 },
  });
  const service = serviceWith(github);
  const result = await service.restoreFromGitHub();
  assert.equal(result.ok, true);
  assert.equal(service.current().count, 7300);
  github.close();
});

test('同期: PATをBearerで送り、payloadをPUTする', async () => {
  const github = await stubGitHub([]);
  const service = serviceWith(github);
  service.increment();
  service.increment();
  const result = await service.backupToGitHub({ force: true });
  assert.equal(result.ok, true);
  assert.equal(github.state.payload.total, 2);
  assert.equal(github.state.payload.today, 2);
  const put = github.state.requests.find((r) => r.method === 'PUT');
  assert.equal(put.headers.authorization, 'Bearer test-pat');
  assert.equal(put.body.branch, 'main');
  assert.equal(service.backupStatus().dirty, false);
  assert.ok(service.backupStatus().last_success_at);
  github.close();
});

test('同期: GitHub側が大きい場合は上書きで減らさない', async () => {
  const github = await stubGitHub({
    total: 7300, last_updated: '2026-12-17', today: 783,
    history: { '2026-12-17': 783 },
  });
  const service = serviceWith(github);
  service.increment(); // ローカルは1
  const result = await service.backupToGitHub({ force: true });
  assert.equal(result.ok, true);
  assert.equal(github.state.payload.total, 7300);
  assert.equal(service.current().count, 7300);
  github.close();
});

test('PAT未設定なら同期をスキップし、statusに理由が出る', async () => {
  const github = await stubGitHub(null);
  const service = serviceWith(github, { githubPat: '' });
  service.increment();
  const result = await service.backupToGitHub({ force: true });
  assert.equal(result.ok, false);
  assert.equal(service.backupStatus().configured, false);
  assert.match(service.backupStatus().last_error, /GITHUB_PAT/);
  assert.equal(github.state.requests.length, 0);
  github.close();
});

test('API: /api/count, /api/count/current, /api/backup/status', async () => {
  const github = await stubGitHub(null);
  const service = serviceWith(github);
  const server = createApp(service).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.on('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const counted = await (await fetch(`${base}/api/count`)).json();
    assert.equal(counted.count, 1);
    const current = await (await fetch(`${base}/api/count/current`)).json();
    assert.equal(current.count, 1);
    assert.equal(current.today, 1);
    const status = await (await fetch(`${base}/api/backup/status`)).json();
    assert.equal(status.configured, true);
    assert.equal(status.dirty, true);
    assert.equal(status.count, 1);
    // 手動同期はsecret未設定なら403
    const manual = await fetch(`${base}/api/backup`, { method: 'POST' });
    assert.equal(manual.status, 403);
  } finally {
    server.close();
    github.close();
  }
});
