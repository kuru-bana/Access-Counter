# Access Counter

サイバーパンク風デザインのアクセスカウンター。桁が増えるたびに自動でボックスが追加され、カウントは GitHub へ自動同期されます。

---

## 機能

- ページを開くたびにカウントが +1
- 桁数に応じて自動でボックスが増える（スライドインアニメーション）
- 数字が変わるたびにフリップアニメーション＋グロウエフェクト
- 日付ごとのアクセス数を記録（JST基準）
- カウントが変わったら約30秒後に GitHub の JSON ファイルへ自動同期（失敗時はリトライ＋5分おきに再送）
- 毎日 0:05（JST）にも日次バックアップ
- 起動時に GitHub 側のバックアップから復元するので、再起動・再デプロイでカウントが戻らない
- 同期の状態を `/api/backup/status` で確認できる

---

## ファイル構成

```
.
├── server.js              # Express サーバー本体
├── counter.json           # ローカルのカウントデータ（自動更新）
├── Choco-tube-plus.json   # GitHub同期先のバックアップ（自動更新）
├── package.json
├── test/
│   └── server.test.js
└── public/
    └── index.html         # フロントエンド
```

---

## API エンドポイント

| メソッド | パス | 説明 |
|---|---|---|
| GET | `/` | カウンター画面 |
| GET | `/api/count` | **+1 して**カウントを返す（`count` + `today` + `date`） |
| GET | `/api/count/current` | カウントを変えずに現在値を返す |
| GET | `/api/backup/status` | GitHub同期の状態（PAT設定有無・最終成功/失敗・未同期の有無） |
| POST | `/api/backup` | 手動同期（`BACKUP_SECRET` 設定時のみ、`x-backup-secret` ヘッダー必須） |
| GET | `/ping` | ヘルスチェック用 |

---

## セットアップ

### ローカルで動かす場合

```bash
npm install
node server.js
```

ブラウザで `http://localhost:5000` を開く。テストは `npm test`。

---

## GitHub 同期の設定

カウントが変わると [`kuru-bana/Access-Counter`](https://github.com/kuru-bana/Access-Counter) の `Choco-tube-plus.json` へ以下の形式で自動更新されます。

```json
{
  "total": 150,
  "last_updated": "2026-06-06",
  "today": 12,
  "history": {
    "2026-06-05": 20,
    "2026-06-06": 12
  }
}
```

同期には PAT（Personal Access Token）が必要です。未設定だと同期は行われず、`/api/backup/status` の `configured` が `false` になります。

### PAT の取得方法

**Fine-grained token（推奨）**
1. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens**
2. 「Generate new token」
3. Repository access: `kuru-bana/Access-Counter` のみ選択
4. Permissions → **Contents: Read and write**
5. トークンをコピーする（期限切れに注意。切れたら同期が止まります）

**Classic token**
1. GitHub → Settings → Developer settings → Personal access tokens → **Tokens (classic)**
2. 「Generate new token」
3. スコープで `repo` にチェック
4. トークンをコピーする

### Render への設定方法

1. Render ダッシュボード → サービス → **Environment**
2. `GITHUB_PAT` にトークンを追加して **Save Changes**（再デプロイされます）
3. デプロイ後、`https://<サービス名>.onrender.com/api/backup/status` を開き、`configured: true` になっていることを確認
4. サイトにアクセスしてから1分ほど待ち、同じURLで `last_success_at` が入り、`last_error` が `null` になれば同期成功です

任意の環境変数:

| 変数 | 説明 |
|---|---|
| `GITHUB_PAT` | 同期用PAT（必須） |
| `BACKUP_SECRET` | 設定すると `POST /api/backup` で手動同期できる |
| `BACKUP_DEBOUNCE_MS` | カウント変更から同期までの待ち時間（既定30000） |
| `GITHUB_OWNER` / `GITHUB_REPO` / `GITHUB_FILE` / `GITHUB_BRANCH` | 同期先の上書き |

---

## Render へのデプロイ

> **注意：** Render のフリープランはファイルシステムが永続せず、再デプロイのたびに `counter.json` がリポジトリの内容に戻ります。そのため起動時に GitHub 側のバックアップから復元し、ローカルとGitHubの大きい方を採用します。PATが設定されていれば、再デプロイしてもカウントは戻りません。
>
> また、フリープランは無アクセスでスリープします。サーバー内部からの自己pingではスリープは防げないため、深夜のcronだけに頼らず、アクセスがあった直後に同期する方式にしています。スリープ自体を防ぎたい場合は、外部の監視サービス（UptimeRobot等）から `/ping` へ定期アクセスしてください。

1. GitHub にこのリポジトリを push する
2. [Render](https://render.com) で「New Web Service」を作成
3. リポジトリを連携
4. 以下を設定

   | 項目 | 値 |
   |---|---|
   | Build Command | `npm install` |
   | Start Command | `node server.js` |

5. Environment に `GITHUB_PAT` を追加
6. Deploy

---

## counter.json について

サーバーが自動で生成・更新します。手動でリセットしたい場合は、GitHub側の `Choco-tube-plus.json` も合わせてリセットしないと、起動時復元で値が戻ります。

```json
{
  "count": 0,
  "daily": {}
}
```

---

## TODO

- アクセスした人のipを自動的に集め情報を収集できる機能を付けたい
