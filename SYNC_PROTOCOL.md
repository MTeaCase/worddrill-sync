# WordDrill Cloud Sync Protocol (v1)

本协议供 **WordDrill Android 客户端** 与 **WordDrill Web 客户端** 共同遵循，后端托管于腾讯云 **EdgeOne Makers**（Node Functions + Blob 强一致存储）。

- **线上正式服务地址**：`https://wdsync.mteacase.dpdns.org`
- **Web 端完整接入指南（含 TypeScript SDK 与联调脚本）**：见 [`WEB_INTEGRATION.md`](./WEB_INTEGRATION.md)

---

## 1. 身份与同步码规范

采用**无账号高熵同步码**（无注册、无密码、零个人信息）：

- **字符表（32 字符，去除 `0/O/1/I`）**：`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`
- **标准格式**：`WD-XXXX-XXXX-XXXX-XXXX-XXXX`（`WD` 前缀 + 5 组 4 字符 = 20 字符载荷，100-bit 熵）
- **规范化规则**（双端一致）：
  1. 去除所有空白符与 `-`，全部转大写；
  2. 必须匹配 `/^WD[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{20}$/`；
  3. 20 字符载荷中去重字符数必须 `>= 6`（拒绝弱口令或全重复字符）；
  4. 格式化为 `WD-XXXX-XXXX-XXXX-XXXX-XXXX`。
- **服务端隔离与原子指针**：`vaultId = SHA-256("worddrill-sync-v1:" + canonicalCode)`，每次写入先落盘不可变快照 `vaults/<vaultId>/revs/rev-<N>.json`，再更新指针 `vaults/<vaultId>/meta.json`（保留当前与上一版两份快照并自动清理更旧版本）。原始同步码仅在 `Authorization` 请求头传输，不写入路径与日志。

---

## 2. 公共请求头与响应约定

| Header | 必填 | 说明 |
| :--- | :--- | :--- |
| `Authorization` | 业务接口必填 | `Bearer WD-XXXX-XXXX-XXXX-XXXX-XXXX` |
| `Content-Type` | `PUT`/`POST` | `application/json; charset=utf-8` |
| `Content-Encoding` | 可选 | EdgeOne Makers 线上请使用明文 UTF-8 JSON（不要对请求体使用 `gzip` 压缩；本地 Node 服务支持 `gzip`/`identity`） |
| `X-WordDrill-Client` | 建议 | `android` 或 `web` |
| `X-WordDrill-Device` | 可选 | 设备名称，最多保留 64 字符 |

- 请求体限制：原始请求体与解压后 JSON 均不得超过 **5 MiB**（超限返回 `413 PAYLOAD_TOO_LARGE`）。
- 所有响应均附带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 与 CORS 响应头。

---

## 3. REST 接口一览

### 3.1 `GET /api/v1/health`
无需鉴权，返回服务状态：
```json
{
  "ok": true,
  "service": "worddrill-sync",
  "version": 1,
  "storage": "edgeone-blob",
  "timestamp": 1798720000000
}
```

### 3.2 `GET /api/v1/sync/meta`
轻量查询云端当前版本（前台节流检查优先调此接口）。
- `404 VAULT_NOT_FOUND`：该同步码尚无云端快照。
- `200 OK`：
```json
{
  "revision": 5,
  "updatedAt": 1798720000000,
  "schemaVersion": 3,
  "payloadBytes": 42180,
  "sha256": "...",
  "deviceName": "Pixel 9",
  "clientPlatform": "android",
  "hasPrev": true,
  "prevRevision": 4,
  "prevUpdatedAt": 1798716400000
}
```

### 3.3 `GET /api/v1/sync/snapshot`
拉取最新完整快照与元信息。
- `404 VAULT_NOT_FOUND`：尚无云端数据。
- `200 OK`：`{ "meta": { ... }, "snapshot": { ... } }`

### 3.4 `PUT /api/v1/sync/snapshot`
基于乐观锁推送快照。请求体：
```json
{
  "baseRevision": 5,
  "force": false,
  "snapshot": {
    "format": "worddrill-backup",
    "version": 3,
    "exportedAt": 1798720100000,
    "settingsUpdatedAt": 1798719000000,
    "settings": { ... },
    "books": [],
    "mistakes": [],
    "starred": [],
    "known": [],
    "blocked": [],
    "daily": [],
    "phraseProgress": [],
    "review": [],
    "practice": [],
    "notes": [],
    "achievements": []
  }
}
```
- **成功 (`200 OK`)**：先写入不可变快照 `revs/rev-<N+1>.json`，再更新 `meta.json` 将原版本指针留存为上一版历史备份，版本号 `revision + 1`，返回 `{ "ok": true, "meta": { ... } }`。
- **并发冲突 (`409 REVISION_CONFLICT`)**：当 `force != true` 且 `baseRevision !== currentRevision` 时返回：
  ```json
  {
    "error": "REVISION_CONFLICT",
    "message": "云端已有更新版本",
    "meta": { ... },
    "snapshot": { ... }
  }
  ```

### 3.5 `POST /api/v1/sync/rollback`
回滚到最近 1 份历史快照（并将当前版本指针互换为新的上一版历史备份，支持反悔回滚）。
- 可选请求体：`{ "expectedRevision": 5 }`
- `404 NO_PREVIOUS_SNAPSHOT`：暂无历史版本。
- `409 REVISION_CONFLICT`：云端版本已变化。
- `200 OK`：`{ "ok": true, "meta": { ... }, "snapshot": { ... } }`（`revision` 仍递增为 `current + 1`）。

---

## 4. Snapshot v3 结构说明

完全向后兼容 WordDrill 现有 `worddrill-backup` v2 格式，并在顶层新增可选跨端偏好字段：

- `format`: 固定 `"worddrill-backup"`
- `version`: `3`
- `exportedAt`: 导出毫秒时间戳
- `settingsUpdatedAt`: 跨端学习偏好最近修改时间戳（毫秒）
- `settings`（仅跨端偏好，不含本机离线 TTS / 提醒 / 本地自动备份配置）：
  - `dailyGoal` (Int), `newQuota` (Int), `reviewQuota` (Int), `mistakeQuota` (Int)
  - `examName` (String), `examDate` (Long)
  - `accent` (`"US"` | `"UK"`), `selfRatingEnabled` (Boolean), `varyDistractors` (Boolean), `revealOptionMeanings` (Boolean)
  - `themeMode` (`"SYSTEM"` | `"LIGHT"` | `"DARK"`), `colorPalette` (`"INDIGO_MIST"` | `"AZURE_SKY"` | `"FOREST_JADE"` | `"CORAL_SUNSET"` | `"VIOLET_AURORA"`)
  - `knownBehavior` (`"ENTER_REVIEW"` | `"FLASHCARD_DIRECT_MASTER"` | `"ALL_DIRECT_MASTER"`), `practiceOrder` (`"SHUFFLE"` | `"BOOK"` | `"ALPHABET"`)
  - `featuredModes` (`PracticeMode[]`，可选值：`FLASHCARD` / `CONFUSABLE` / `PHRASE_DISTINCTION` / `COLLOCATION` / `PHRASE_FLASHCARD` / `RARE_MEANING` / `EN_ZH` / `ZH_EN` / `ZH_EN_SPELL` / `LISTEN_SPELL` / `LISTEN_ZH` / `EX_SPELL` / `FORM` / `MIXED`), `keepMistakesPermanently` (Boolean)

---

## 5. 客户端冲突合并规范（Android & Web 一致）

1. **无并发 (`baseRevision == cloudRevision`)**：整包覆盖写入，单端取消收藏、清空笔记、删除自建词库直接生效。
2. **并发冲突 (`409 REVISION_CONFLICT`)**：客户端将服务端返回的最新 `snapshot` 与本地数据按以下规则合并后写回本地，再用新 `meta.revision` 作为 `baseRevision` 重试推送（最多 2 次）：
   - `books`：按词库名与词条（忽略大小写）合并新增；
   - `review`：按 `lastAt` 较新者胜出；
   - `mistakes`：`wrong`、`lastAt` 取较大值，`streak` 与 `mode` 取 `lastAt` 较新者；
   - `phraseProgress`：`correctCount`、`wrongCount`、`lastAt` 取较大值，`streak` 取 `lastAt` 较新者，`starred` 取并集；
   - `daily` / `practice`：计数与时间取较大值；
   - `starred` / `known` / `blocked` / `achievements`：并集保留（若词条标为 `known`，清理该词的 `review`/`mistakes`）；
   - `notes`：本地为空时采用云端非空笔记，本地已有编辑时保留本地；
   - `settings`：比较 `settingsUpdatedAt`，时间戳较新一方覆盖另一方。
3. **首次绑定已有同步码**：
   - 仅当本地与云端**均有数据**时引导用户选择「智能合并」或「以云端覆盖本地」；
   - 任一边为空时自动无感同步。
