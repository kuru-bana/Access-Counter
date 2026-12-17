const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cron = require('node-cron');

const DEFAULTS = {
  port: 5000,
  dataFile: path.join(__dirname, 'counter.json'),
  githubOwner: 'kuru-bana',
  githubRepo: 'Access-Counter',
  githubFile: 'Choco-tube-plus.json',
  githubBranch: 'main',
  githubApiBase: 'https://api.github.com',
  githubPat: '',
  backupSecret: '',
  // カウントが変わってからこの時間後にGitHubへ同期する。
  // 深夜0時のcronだけだと、Renderフリープランではスリープ中で
  // 実行されないことがあるため、アクセスがあった直後にも同期する。
  backupDebounceMs: 30 * 1000,
  backupRetryDelaysMs: [1000, 3000, 10000],
  requestTimeoutMs: 10 * 1000,
};

function configFromEnv(env = process.env) {
  const num = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    ...DEFAULTS,
    port: num(env.PORT, DEFAULTS.port),
    dataFile: env.DATA_FILE || DEFAULTS.dataFile,
    githubOwner: env.GITHUB_OWNER || DEFAULTS.githubOwner,
    githubRepo: env.GITHUB_REPO || DEFAULTS.githubRepo,
    githubFile: env.GITHUB_FILE || DEFAULTS.githubFile,
    githubBranch: env.GITHUB_BRANCH || DEFAULTS.githubBranch,
    githubApiBase: (env.GITHUB_API_BASE || DEFAULTS.githubApiBase).replace(/\/$/, ''),
    githubPat: env.GITHUB_PAT || '',
    backupSecret: env.BACKUP_SECRET || '',
    backupDebounceMs: num(env.BACKUP_DEBOUNCE_MS, DEFAULTS.backupDebounceMs),
  };
}

// JSTの日付 (YYYY-MM-DD)。toISOString() はUTCなので使わない。
const jstDateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
function todayJst(now = new Date()) {
  return jstDateFormat.format(now);
}

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function normalizeData(raw) {
  const data = { count: toCount(raw && raw.count), daily: {} };
  const daily = (raw && (raw.daily || raw.history)) || {};
  if (daily && typeof daily === 'object' && !Array.isArray(daily)) {
    for (const [date, value] of Object.entries(daily)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) data.daily[date] = toCount(value);
    }
  }
  return data;
}

// GitHub側のバックアップ形式 {total, last_updated, today, history} を
// ローカル形式 {count, daily} に変換する。[] のような旧形式は無視する。
function dataFromBackup(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return normalizeData({ count: payload.total, daily: payload.history });
}

// どちらか大きい方を採用する。再起動でローカルが0に戻っても、
// GitHub側の値を上書きして消すことがない。
function mergeData(local, remote) {
  if (!remote) return local;
  const merged = { count: Math.max(local.count, remote.count), daily: { ...remote.daily } };
  for (const [date, value] of Object.entries(local.daily)) {
    merged.daily[date] = Math.max(value, merged.daily[date] || 0);
  }
  return merged;
}

function createCounterService(config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  let data = loadLocal();
  let dirty = false;
  let backupTimer = null;
  let backupInFlight = null;
  const status = {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    restoredAt: null,
    restoreError: null,
  };

  function loadLocal() {
    try {
      if (!fs.existsSync(cfg.dataFile)) return { count: 0, daily: {} };
      return normalizeData(JSON.parse(fs.readFileSync(cfg.dataFile, 'utf8')));
    } catch (err) {
      // 壊れたファイルで起動不能にしない。退避してGitHub復元に任せる。
      console.error(`[counter] ${cfg.dataFile} を読めませんでした: ${err.message}`);
      try {
        fs.renameSync(cfg.dataFile, `${cfg.dataFile}.corrupt-${Date.now()}`);
      } catch { /* 退避できなくても続行する */ }
      return { count: 0, daily: {} };
    }
  }

  function saveLocal() {
    const tmp = `${cfg.dataFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, cfg.dataFile);
  }

  function githubPath() {
    const file = cfg.githubFile.split('/').map(encodeURIComponent).join('/');
    return `/repos/${encodeURIComponent(cfg.githubOwner)}/${encodeURIComponent(cfg.githubRepo)}/contents/${file}`;
  }

  async function githubRequest(method, urlPath, body) {
    const headers = {
      'User-Agent': 'access-counter-backup',
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (cfg.githubPat) headers.Authorization = `Bearer ${cfg.githubPat}`;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${cfg.githubApiBase}${urlPath}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(cfg.requestTimeoutMs),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed };
  }

  // GitHub上の現在のバックアップを読む。公開リポジトリならPATなしでも読める。
  async function fetchRemote() {
    const res = await githubRequest('GET', `${githubPath()}?ref=${encodeURIComponent(cfg.githubBranch)}`);
    if (res.status === 404) return { sha: null, data: null };
    if (res.status !== 200) {
      const message = (res.body && res.body.message) || `HTTP ${res.status}`;
      throw new Error(`GitHub GET failed: ${res.status} ${message}`);
    }
    let payload = null;
    try {
      payload = JSON.parse(Buffer.from(res.body.content || '', 'base64').toString('utf8'));
    } catch { payload = null; }
    return { sha: res.body.sha || null, data: dataFromBackup(payload) };
  }

  // 起動時復元: Renderの再起動・再デプロイで counter.json が
  // リポジトリの初期値に戻っても、GitHub側の最新値を引き継ぐ。
  async function restoreFromGitHub() {
    try {
      const remote = await fetchRemote();
      const merged = mergeData(data, remote.data);
      if (merged.count !== data.count || JSON.stringify(merged.daily) !== JSON.stringify(data.daily)) {
        data = merged;
        saveLocal();
        console.log(`[restore] GitHubから復元しました (total: ${data.count})`);
      }
      status.restoredAt = new Date().toISOString();
      status.restoreError = null;
      return { ok: true, count: data.count };
    } catch (err) {
      status.restoreError = err.message;
      console.error(`[restore] GitHubから復元できませんでした: ${err.message}`);
      return { ok: false, error: err.message, count: data.count };
    }
  }

  async function backupOnce() {
    const remote = await fetchRemote();
    // 書く前にGitHub側とマージして、値が後退する上書きを防ぐ。
    const merged = mergeData(data, remote.data);
    if (merged.count !== data.count) {
      data = merged;
      saveLocal();
    }
    const date = todayJst();
    const payload = {
      total: data.count,
      last_updated: date,
      today: data.daily[date] || 0,
      history: data.daily,
    };
    const snapshotCount = data.count;
    const putBody = {
      message: `[backup] ${date} — total: ${payload.total}, today: ${payload.today}`,
      content: Buffer.from(JSON.stringify(payload, null, 2) + '\n').toString('base64'),
      branch: cfg.githubBranch,
      ...(remote.sha ? { sha: remote.sha } : {}),
    };
    const res = await githubRequest('PUT', githubPath(), putBody);
    if (res.status !== 200 && res.status !== 201) {
      const message = (res.body && res.body.message) || `HTTP ${res.status}`;
      const err = new Error(`GitHub PUT failed: ${res.status} ${message}`);
      err.status = res.status;
      throw err;
    }
    return snapshotCount;
  }

  async function backupToGitHub({ force = false } = {}) {
    if (!cfg.githubPat) {
      status.lastError = 'GITHUB_PAT is not set';
      console.log('[backup] GITHUB_PAT が未設定のためスキップします');
      return { ok: false, skipped: true, error: status.lastError };
    }
    if (!dirty && !force) return { ok: true, skipped: true };
    if (backupInFlight) return backupInFlight;

    backupInFlight = (async () => {
      status.lastAttemptAt = new Date().toISOString();
      let lastErr = null;
      for (let attempt = 0; attempt <= cfg.backupRetryDelaysMs.length; attempt++) {
        try {
          const snapshotCount = await backupOnce();
          status.lastSuccessAt = new Date().toISOString();
          status.lastError = null;
          // 同期中に増えた分は未同期として残し、再度スケジュールする。
          dirty = data.count !== snapshotCount;
          if (dirty) scheduleBackup();
          console.log(`[backup] GitHubへの同期成功 (total: ${snapshotCount})`);
          return { ok: true, count: snapshotCount };
        } catch (err) {
          lastErr = err;
          // 401/403/404 は設定の問題なのでリトライしても直らない。
          // 409/422 (sha競合) と 5xx・通信エラーだけ再試行する。
          const retryable = !err.status || err.status >= 500 || err.status === 409 || err.status === 422;
          if (!retryable || attempt === cfg.backupRetryDelaysMs.length) break;
          await new Promise((resolve) => setTimeout(resolve, cfg.backupRetryDelaysMs[attempt]));
        }
      }
      status.lastError = lastErr ? lastErr.message : 'unknown error';
      console.error(`[backup] GitHubへの同期失敗: ${status.lastError}`);
      return { ok: false, error: status.lastError };
    })();

    try {
      return await backupInFlight;
    } finally {
      backupInFlight = null;
    }
  }

  function scheduleBackup() {
    if (!cfg.githubPat || backupTimer) return;
    backupTimer = setTimeout(() => {
      backupTimer = null;
      backupToGitHub();
    }, cfg.backupDebounceMs);
    if (backupTimer.unref) backupTimer.unref();
  }

  function increment() {
    data.count += 1;
    const date = todayJst();
    data.daily[date] = (data.daily[date] || 0) + 1;
    saveLocal();
    dirty = true;
    scheduleBackup();
    return { count: data.count, today: data.daily[date], date };
  }

  function current() {
    const date = todayJst();
    return { count: data.count, today: data.daily[date] || 0, date };
  }

  function backupStatus() {
    return {
      configured: Boolean(cfg.githubPat),
      target: `${cfg.githubOwner}/${cfg.githubRepo}:${cfg.githubFile}@${cfg.githubBranch}`,
      dirty,
      ...current(),
      last_attempt_at: status.lastAttemptAt,
      last_success_at: status.lastSuccessAt,
      last_error: status.lastError,
      restored_at: status.restoredAt,
      restore_error: status.restoreError,
    };
  }

  return {
    config: cfg,
    increment,
    current,
    backupStatus,
    backupToGitHub,
    restoreFromGitHub,
    get data() { return data; },
  };
}

function createApp(service) {
  const app = express();
  app.disable('x-powered-by');

  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/count', (req, res) => {
    res.json(service.increment());
  });

  app.get('/api/count/current', (req, res) => {
    res.json(service.current());
  });

  // 同期が動いているか外から確認するためのエンドポイント。
  // PATの値そのものは返さず、設定有無と最終結果だけを返す。
  app.get('/api/backup/status', (req, res) => {
    res.json(service.backupStatus());
  });

  // 手動同期。BACKUP_SECRET を設定した場合のみ有効。
  app.post('/api/backup', async (req, res) => {
    const secret = service.config.backupSecret;
    const given = req.get('x-backup-secret') || '';
    const ok = secret
      && given.length === secret.length
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
    if (!ok) return res.status(403).json({ error: 'forbidden' });
    const result = await service.backupToGitHub({ force: true });
    return res.status(result.ok ? 200 : 502).json(result);
  });

  app.get('/ping', (req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  return app;
}

async function main() {
  const cfg = configFromEnv();
  const service = createCounterService(cfg);
  const app = createApp(service);

  if (!cfg.githubPat) {
    console.warn('[backup] GITHUB_PAT が未設定です。GitHub同期は無効です。');
  }

  // 先に復元してから受付開始する。復元前にカウントすると
  // リセットされた値で上書きしかねないため。
  await service.restoreFromGitHub();

  const server = app.listen(cfg.port, '0.0.0.0', () => {
    console.log(`Server running on port ${cfg.port} (total: ${service.current().count})`);
  });

  // 日次バックアップ (JST 0:05)。当日分が確定した直後に送る。
  // ただしRenderフリープランではスリープ中に実行されないことがあるため、
  // 本命はアクセス時の定期同期 (scheduleBackup) の方。
  cron.schedule('5 0 * * *', () => {
    console.log('[cron] 日次バックアップ開始');
    service.backupToGitHub({ force: true });
  }, { timezone: 'Asia/Tokyo' });

  // 取りこぼし防止: 未同期の変更が残っていたら5分おきに再送する。
  const retryTimer = setInterval(() => service.backupToGitHub(), 5 * 60 * 1000);
  retryTimer.unref();

  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[${signal}] 終了前にGitHubへ同期します`);
      await Promise.race([
        service.backupToGitHub({ force: true }),
        new Promise((resolve) => setTimeout(resolve, 8000)),
      ]);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  createApp,
  createCounterService,
  configFromEnv,
  todayJst,
  mergeData,
  dataFromBackup,
};
