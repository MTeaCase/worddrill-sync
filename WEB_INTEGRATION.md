# WordDrill Web 端云同步接入指南（v1 协议 · 对齐 Android v2.0.0）

本文档面向 **WordDrill Web 端协作者**，提供与 **WordDrill Android v2.0.0** 100% 互通的云同步接入说明、完整数据格式、冲突合并规范、可直接复用的 TypeScript 客户端代码及联调自测清单。底层协议规范另见 [`SYNC_PROTOCOL.md`](./SYNC_PROTOCOL.md)。

---

## 1. 服务概览与核心约束

- **线上正式服务地址**：`https://wdsync.mteacase.dpdns.org`
- **托管平台**：腾讯云 EdgeOne Makers（Node Functions + EdgeOne Blob 强一致存储）
- **CORS**：服务端已默认返回 `Access-Control-Allow-Origin: *`、`Access-Control-Allow-Methods: GET, PUT, POST, OPTIONS` 及全部自定义请求头放行，浏览器端可直接 `fetch` 调用，无需自建代理。
- **隐私与无账号模型**：
  - 无注册、无登录、无邮箱/手机号，仅靠一个 **100-bit 高熵同步码** 隔离数据空间。
  - 原始同步码仅放在 `Authorization: Bearer <CODE>` 请求头中，服务端使用 `vaultId = SHA-256("worddrill-sync-v1:" + canonicalCode)` 作为存储隔离键，不落盘、不写日志。
  - 每次写入都会先落盘不可变快照 `revs/rev-<N>.json`，再原子更新指针 `meta.json`，云端始终保留「当前版本 + 上一版本」两份快照，支持一键回滚与反悔回滚。

> **重要避坑（EdgeOne Makers 线上限制）**
> 1. **不要对请求体做 `gzip` 压缩**：`PUT / POST` 请直接发送**明文 UTF-8 JSON**（`Content-Type: application/json; charset=utf-8`，不要带 `Content-Encoding: gzip`）。EdgeOne Makers 网关会按 UTF-8 文本解码请求体，二进制 gzip 流会被破坏导致 `400 INVALID_BODY`。
> 2. **体积上限 5 MiB**：单次 `PUT` 请求体字节数不得超过 `5 * 1024 * 1024`（5 MiB），超限返回 `413 PAYLOAD_TOO_LARGE`。
> 3. **未实现字段必须原样透传**：若 Web 端暂未支持 Android 的某些模块（如 `phraseProgress`、`achievements`、部分 `settings` 项或自定义 `books`），拉取后请缓存原始字段并在推送时**原样带回**，避免把 Android 端的数据覆盖清空。

---

## 2. 同步码规范（双端与服务端完全一致）

- **字符表（32 字符，剔除易混淆的 `0/O/1/I`）**：`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`
- **标准格式**：`WD-XXXX-XXXX-XXXX-XXXX-XXXX`（`WD` 前缀 + 5 组 4 字符 = 20 字符载荷）
- **规范化规则**：
  1. 去除所有空白符与连字符 `-`，全部转大写；
  2. 必须匹配正则 `/^WD[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{20}$/`；
  3. 20 字符载荷中去重后的不同字符数必须 `>= 6`（拒绝弱口令或重复串）；
  4. 按每 4 位用 `-` 拼接为 `WD-XXXX-XXXX-XXXX-XXXX-XXXX`。
- **界面脱敏显示**：`WD-XXXX-••••-••••-••••-XXXX`（仅展示首尾两组，点击可完整显示或复制）。

```ts
// syncCode.ts
export const SYNC_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SYNC_PATTERN = /^WD[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{20}$/;

export function normalizeSyncCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\s-]+/g, "").toUpperCase();
  if (!SYNC_PATTERN.test(cleaned)) return null;
  const body = cleaned.slice(2);
  if (new Set(body).size < 6) return null;
  return `WD-${body.match(/.{4}/g)!.join("-")}`;
}

export function generateSyncCode(): string {
  const bytes = new Uint8Array(20);
  while (true) {
    crypto.getRandomValues(bytes);
    // 256 是 32 的整数倍，bytes[i] & 31 完全无模偏差
    let body = "";
    for (let i = 0; i < 20; i++) {
      body += SYNC_ALPHABET[bytes[i] & 31];
    }
    if (new Set(body).size >= 6) {
      return `WD-${body.match(/.{4}/g)!.join("-")}`;
    }
  }
}

export function maskSyncCode(canonical: string): string {
  const normalized = normalizeSyncCode(canonical);
  if (!normalized) return "WD-••••";
  const parts = normalized.split("-");
  return `WD-${parts[1]}-••••-••••-••••-${parts[5]}`;
}
```

---

## 3. REST API 接口规范

### 3.1 公共请求头

| Header | 必填 | 说明 |
| :--- | :--- | :--- |
| `Authorization` | 除 `/health` 外必填 | `Bearer WD-XXXX-XXXX-XXXX-XXXX-XXXX`（先做 `normalizeSyncCode`） |
| `Content-Type` | `PUT` / `POST` 必填 | `application/json; charset=utf-8` |
| `X-WordDrill-Client` | 强烈建议 | 固定传 `web` |
| `X-WordDrill-Device` | 建议 | 仅保留可见 ASCII，最长 64 字符（如 `Chrome / Windows` 或 `Safari / macOS`） |

所有响应均自带 `Cache-Control: no-store`。

### 3.2 接口一览

#### ① `GET /api/v1/health`（健康检查，无需鉴权）
```json
{
  "ok": true,
  "service": "worddrill-sync",
  "version": 1,
  "storage": "edgeone-blob",
  "timestamp": 1798720000000
}
```

#### ② `GET /api/v1/sync/meta`（轻量探测云端版本）
用于页面切回前台的节流检查、轮询是否有新版本，不传输整包数据。

- **`200 OK`**：返回 `CloudSyncMeta`
```json
{
  "revision": 5,
  "updatedAt": 1798720000000,
  "schemaVersion": 3,
  "payloadBytes": 42180,
  "sha256": "a1b2c3...",
  "deviceName": "Pixel 9",
  "clientPlatform": "android",
  "hasPrev": true,
  "prevRevision": 4,
  "prevUpdatedAt": 1798716400000
}
```
- **`404 Not Found`**（`error: "VAULT_NOT_FOUND"`）：该同步码下尚无云端快照。

#### ③ `GET /api/v1/sync/snapshot`（拉取最新完整快照）
- **`200 OK`**：
```json
{
  "meta": { "...CloudSyncMeta" },
  "snapshot": { "...WordDrillSnapshotV3" }
}
```
- **`404 Not Found`**（`error: "VAULT_NOT_FOUND"`）：云端暂无数据。

#### ④ `PUT /api/v1/sync/snapshot`（乐观锁推送快照）
请求体：
```json
{
  "baseRevision": 5,
  "force": false,
  "snapshot": {
    "format": "worddrill-backup",
    "version": 3,
    "exportedAt": 1798720100000,
    "settingsUpdatedAt": 1798719000000,
    "settings": { "...SyncableSettings" },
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
- **`200 OK`**：写入成功，云端 `revision` 递增为 `current + 1`，返回 `{ "ok": true, "meta": { ... } }`。
- **`409 Conflict`**（`error: "REVISION_CONFLICT"`）：当 `force !== true` 且 `baseRevision !== 云端当前 revision` 时返回，**响应体已内联携带云端最新 `meta` 与 `snapshot`**，客户端可直接本地合并后用新 `meta.revision` 重试：
```json
{
  "error": "REVISION_CONFLICT",
  "message": "云端已有更新版本",
  "meta": { "...最新 CloudSyncMeta" },
  "snapshot": { "...最新 WordDrillSnapshotV3" }
}
```

#### ⑤ `POST /api/v1/sync/rollback`（回滚到云端上一版本）
将云端恢复到上一份历史快照，并把当前版本保留为新的上一版本（支持反悔回滚）。`revision` 仍会递增 `current + 1`。

请求体（可为空对象 `{}`）：
```json
{
  "expectedRevision": 5
}
```
- **`200 OK`**：返回 `{ "ok": true, "meta": { ... }, "snapshot": { ... } }`，客户端应立即用返回的 `snapshot` 覆盖本地状态并更新 `lastRevision`。
- **`404 Not Found`**（`error: "NO_PREVIOUS_SNAPSHOT"`）：尚无上一版本（例如只有 rev 1）。
- **`409 Conflict`**（`error: "REVISION_CONFLICT"`）：云端版本已变化，需刷新后再回滚。

### 3.3 错误码速查表

| HTTP | `error` | 含义与推荐提示 |
| :--- | :--- | :--- |
| `400` | `INVALID_BODY` | 请求体 JSON / `baseRevision` / `snapshot.format` 无效（检查是否误开了 gzip 或漏传 `format: "worddrill-backup"`） |
| `401` | `INVALID_SYNC_CODE` | 同步码格式错误或熵不足 |
| `404` | `VAULT_NOT_FOUND` | 同步码有效但云端尚无数据（首次绑定可直接上传） |
| `404` | `NO_PREVIOUS_SNAPSHOT` | 云端暂无历史版本可回滚 |
| `409` | `REVISION_CONFLICT` | 云端版本更新，触发合并重试 |
| `413` | `PAYLOAD_TOO_LARGE` | 请求体超过 5 MiB 上限 |
| `500` | `SYNC_FAILED` | 服务端存储异常，稍后重试 |

---

## 4. Snapshot v3 完整数据格式（与 Android v2.0.0 逐字段对齐）

与 WordDrill 本地 JSON 备份格式完全一致（`format` 必须为 `"worddrill-backup"`，`version` 为 `3`）。

```ts
export interface WordDrillSnapshotV3 {
  format: "worddrill-backup";
  version: 3;
  exportedAt: number;              // 毫秒时间戳
  settingsUpdatedAt?: number;      // 跨端偏好最近修改毫秒时间戳（用于 LWW 冲突裁决）
  settings?: Partial<SyncableSettings>;

  books: CustomBookEntry[];        // 仅自建词库（builtin === false）
  mistakes: MistakeEntry[];        // 错题记录
  starred: string[];               // 收藏单词文本列表（忽略大小写匹配内置+自建词库）
  known: string[];                 // 已掌握（不再抽取）单词文本列表
  blocked: string[];               // 已屏蔽单词文本列表
  daily: DailyEntry[];             // 每日学习打卡
  phraseProgress?: PhraseProgressEntry[]; // 词组/固定搭配学习进度
  review: ReviewEntry[];           // 间隔重复（SRS）排期状态
  practice: PracticeEntry[];       // 单词累计练习次数
  notes?: NoteEntry[];             // 单词个人助记笔记
  achievements?: AchievementEntry[]; // 已解锁成就
}
```

### 4.1 各集合项字段定义

```ts
/** 自建词库（不含内置词库） */
export interface CustomBookEntry {
  name: string;
  words: Array<{
    w: string;       // 英文单词（必填）
    pos: string;     // 词性，如 "n." / "v." / ""
    m: string;       // 中文释义
    star: boolean;   // 是否收藏
    block: boolean;  // 是否屏蔽
    ex: string;      // 例句，中英文用 "||" 分隔，如 "Stay hungry.||保持渴望。"
    us: string;      // 美式音标
    uk: string;      // 英式音标
    ph: string;      // 短语，中英文用 "=" 分隔
    known: boolean;  // 是否已掌握
    note?: string;   // 个人笔记（非空时输出）
  }>;
}

/** 错题项 */
export interface MistakeEntry {
  w: string;         // 单词文本
  wrong: number;     // 累计答错次数
  mode: string;      // 最近答错的 PracticeMode 枚举名，如 "EN_ZH"
  lastAt: number;    // 最近一次答错/练习时间戳（ms）
  streak: number;    // 当前连续答对次数（达到 2 次在非永久错题本模式下移出错题本）
}

/** 每日打卡 */
export interface DailyEntry {
  d: string;         // 日期字符串 "YYYY-MM-DD"（本地时区）
  a: number;         // 当日答题总数 (answered)
  c: number;         // 当日答对数 (correct)
}

/** 词组与固定搭配进度 */
export interface PhraseProgressEntry {
  phraseKey: string; // 词组唯一标识（非空）
  kind: "collocation" | "phrase_group" | string;
  category: string;  // "verb" | "adj" | "prep" | "noun" | ""
  correctCount: number;
  wrongCount: number;
  streak: number;
  starred: boolean;
  lastAt: number;    // 毫秒时间戳
}

/** 间隔重复（SRS）进度 */
export interface ReviewEntry {
  w: string;         // 单词文本
  level: number;     // 熟练度等级（>= 0）
  dueAt: number;     // 下次到期复习时间戳（ms）
  lastAt: number;    // 最近复习时间戳（ms）
  lapses: number;    // 遗忘/重学次数
  ease: number;      // 难度因子（默认 2.5，需 > 0）
}

/** 累计练习次数 */
export interface PracticeEntry {
  w: string;         // 单词文本
  times: number;     // 累计练习次数
  lastAt: number;    // 最近练习时间戳（ms）
}

/** 单词个人笔记 */
export interface NoteEntry {
  w: string;         // 单词文本
  note: string;      // 非空笔记文本
}

/** 成就 */
export interface AchievementEntry {
  key: string;       // 成就 key
  unlockedAt: number;// 解锁时间戳（ms）
}
```

### 4.2 `settings` 跨端偏好全量枚举表

`settings` 仅包含**跨端学习与视觉偏好**，**不含**设备本地项（如离线 TTS 开关、语速、通知提醒时间、当前选中词库 ID、本地自动备份间隔等）。

| 字段 | 类型 | 合法范围 / 精确枚举值 | 默认值 |
| :--- | :--- | :--- | :--- |
| `dailyGoal` | `number` | `5 ~ 200` | `30` |
| `newQuota` | `number` | `0 ~ 100` | `20` |
| `reviewQuota` | `number` | `0 ~ 100` | `30` |
| `mistakeQuota` | `number` | `0 ~ 100` | `10` |
| `examName` | `string` | 考试名称，如 `"高考"` / `""` | `""` |
| `examDate` | `number` | 考试日期毫秒时间戳，`0` 表示未设置 | `0` |
| `accent` | `string` | `"US"` \| `"UK"` | `"US"` |
| `selfRatingEnabled` | `boolean` | 是否开启自评模式 | `false` |
| `varyDistractors` | `boolean` | 干扰项是否动态变化 | `true` |
| `revealOptionMeanings` | `boolean` | 选完后是否展示所有选项释义 | `false` |
| `themeMode` | `string` | `"SYSTEM"` \| `"LIGHT"` \| `"DARK"` | `"SYSTEM"` |
| `colorPalette` | `string` | `"INDIGO_MIST"` \| `"AZURE_SKY"` \| `"FOREST_JADE"` \| `"CORAL_SUNSET"` \| `"VIOLET_AURORA"` | `"INDIGO_MIST"` |
| `knownBehavior` | `string` | `"ENTER_REVIEW"` \| `"FLASHCARD_DIRECT_MASTER"` \| `"ALL_DIRECT_MASTER"` | `"ENTER_REVIEW"` |
| `practiceOrder` | `string` | `"SHUFFLE"` \| `"BOOK"` \| `"ALPHABET"` | `"SHUFFLE"` |
| `featuredModes` | `string[]` | 见下方 14 种 `PracticeMode` 枚举名 | `["FLASHCARD","CONFUSABLE","PHRASE_DISTINCTION","RARE_MEANING","EN_ZH","ZH_EN_SPELL"]` |
| `keepMistakesPermanently` | `boolean` | 错题是否永久保留在错题本 | `false` |

**`PracticeMode` 14 个枚举值**：
`FLASHCARD`、`CONFUSABLE`、`PHRASE_DISTINCTION`、`COLLOCATION`、`PHRASE_FLASHCARD`、`RARE_MEANING`、`EN_ZH`、`ZH_EN`、`ZH_EN_SPELL`、`LISTEN_SPELL`、`LISTEN_ZH`、`EX_SPELL`、`FORM`、`MIXED`。

> **单调时间戳提醒**：每次用户修改上述任意可同步设置项时，Web 端应更新本地 `settingsUpdatedAt = Math.max(Date.now(), prevSettingsUpdatedAt + 1)`，并在应用云端设置后同步记录云端的 `settingsUpdatedAt`，避免“刚拉下云端设置又触发本地 dirty 重推”的死循环。

---

## 5. 客户端同步流程与状态机

### 5.1 本地需持久化的同步元数据（`localStorage`）

```ts
export interface CloudSyncLocalState {
  syncCode: string | null;       // 规范化后的同步码，如 "WD-..."
  autoSyncEnabled: boolean;      // 默认 true
  lastRevision: number;          // 最近一次与云端对齐的版本号，未对齐为 0
  lastSyncedAt: number;          // 最近一次成功同步的时间戳（ms）
  lastCheckAt: number;           // 最近一次前台检查 meta 的时间戳（ms）
  hasPrev: boolean;              // 云端是否存在可回滚的上一版本
  prevUpdatedAt: number;         // 上一版本更新时间（ms）
  dirty: boolean;                // 本地自上次同步后是否有未上传变更
}
```

### 5.2 五大核心流程

1. **开启云同步（新建空间）**：
   - 调用 `generateSyncCode()` 生成新同步码；
   - 导出本地快照并调用 `PUT /api/v1/sync/snapshot`（`baseRevision: 0, force: false`）；
   - 成功后保存 `syncCode` 与 `meta.revision`，提示用户妥善保存同步码（支持一键复制）。

2. **绑定已有同步码（跨端接力）**：
   - 先做 `normalizeSyncCode(input)`，不合法直接提示格式错误；
   - 调用 `GET /api/v1/sync/snapshot` 探测云端状态，按本地是否有数据分 4 种情况：
     - **云端 404 + 本地有数据**：直接以 `baseRevision: 0` 上传本地数据；
     - **云端 404 + 本地无数据**：直接绑定并上传空快照（或等待后续学习产生数据后上传）；
     - **云端 200 + 本地无数据**：直接用云端快照覆盖本地（无感恢复）；
     - **云端 200 + 本地有数据**：**弹出选择框**让用户二选一：
       1. **「智能合并（推荐）」**：按第 6 节规则把云端合并到本地，再以 `baseRevision = probedMeta.revision` 推送合并结果；
       2. **「以云端覆盖本地」**：直接用 `probedSnapshot` 替换本地数据并保存 `probedMeta.revision`（不推送）。

3. **标准同步（`syncNow` / 自动同步）**：
   - 先调用轻量的 `GET /api/v1/sync/meta`：
     - **`404`**：本地直接 `push(baseRevision = 0)`；
     - **`meta.revision > lastRevision`**：拉取 `GET /api/v1/sync/snapshot`：
       - 若 `lastRevision > 0 && !dirty`：说明本端无未提交改动，**直接整包替换本地**（这样 Android 端做的取消收藏、删笔记、删自定义词库能准确同步到 Web 端）；
       - 否则（本端也有改动或首次对齐）：**智能合并到本地**，再以 `baseRevision = snapshot.meta.revision` 推送；
     - **`meta.revision === lastRevision && (dirty || lastRevision === 0)`**：直接 `push(baseRevision = meta.revision)`；
     - **否则**：已是最新，刷新 `lastSyncedAt` 与 `hasPrev` 即可。

4. **自动同步触发时机（Web 推荐策略）**：
   - **学习/收藏/笔记/设置变更后**：置 `dirty = true`，**防抖 4 秒**后自动推送（使用单调递增的 `editVersion` 计数器，防止推送期间又有新编辑被错误清掉 `dirty`）；
   - **标签页重新可见（`document.visibilitychange` → `visible`）**：若 `autoSyncEnabled && Date.now() - lastCheckAt >= 120_000`（2 分钟节流），自动检查一次 `meta`；
   - **网络恢复（`window.addEventListener("online", ...)`）**：若 `dirty` 为真，立即补传；
   - **切后台/准备关闭页面（`visibilitychange` → `hidden` / `pagehide`）**：若 `dirty` 为真，可尝试 `fetch(..., { keepalive: true })`（注意浏览器 `keepalive` 单个请求有 64 KB 限制，大于 60 KB 时直接用普通异步 `fetch` 即可）。

5. **强制操作与应急回滚（放在云同步设置弹窗的“高级操作”折叠区）**：
   - **以云端覆盖本地**：`GET /snapshot` → 整包替换本地；
   - **用本地覆盖云端**：`PUT /snapshot` 传 `force: true`；
   - **回滚云端到上一版本**：`POST /rollback` 传 `{ expectedRevision: lastRevision || undefined }` → 用返回的 `snapshot` 整包替换本地。

---

## 6. 双端一致的冲突合并规范（Merge Rules）

**何时用整包替换，何时用智能合并？**
- **无并发修改**（`lastRevision > 0 && !dirty` 拉取，或 `PUT` 命中当前 `baseRevision`）：**整包覆盖**。单端取消星标、删笔记、删词库直接生效。
- **有并发冲突**（双端同时修改，收到 `409 REVISION_CONFLICT`，或首次绑定双端都有数据选择“智能合并”）：按以下规则合并（与 Android `BackupRepository.kt` 一字不差）：

| 字段 | 合并规则 |
| :--- | :--- |
| `books` | 按词库名 `name.trim()` 匹配：云端新增词库直接加入；同名词库内按 `w.toLowerCase()` 合并新增单词；已存在词条的 `star`/`block`/`known` 取 OR，`note` 在本地为空时补齐 |
| `review` | 按 `w.toLowerCase()` 匹配：**`lastAt` 较新者胜出**（保留其整条 `level/dueAt/lastAt/lapses/ease`） |
| `mistakes` | 按 `w.toLowerCase()` 匹配：`wrong` 取 `max`，`lastAt` 取 `max`；**`streak` 与 `mode` 取 `lastAt` 较新者**（避免合并后把刚答错重置为 0 的 `streak` 覆盖掉） |
| `phraseProgress` | 按 `phraseKey` 匹配：`correctCount`、`wrongCount`、`lastAt` 取 `max`；`starred` 取 OR；**`streak` 取 `lastAt` 较新者** |
| `daily` | 按日期 `d` 匹配：`a`（answered）与 `c`（correct）各自取 `max` |
| `practice` | 按 `w.toLowerCase()` 匹配：`times` 与 `lastAt` 各自取 `max` |
| `starred` / `blocked` | 按 `word.toLowerCase()` 取并集 |
| `known` | 按 `word.toLowerCase()` 取并集；**且凡在 `known` 中的词，必须从 `review` 与 `mistakes` 中移除** |
| `notes` | 按 `w.toLowerCase()` 匹配：**本地笔记为空时采用云端非空笔记；本地已有笔记时保留本地** |
| `achievements` | 按 `key` 取并集（保留较早或已有的 `unlockedAt`） |
| `settings` | 比较顶层 `settingsUpdatedAt`：**时间戳更大的一方覆盖另一方**（仅覆盖有效字段，未提供字段保持原值） |

---

## 7. 可直接复用的 TypeScript SDK 代码

### 7.1 HTTP 客户端（`cloudSyncClient.ts`）

```ts
import { normalizeSyncCode } from "./syncCode";

export const DEFAULT_SYNC_BASE_URL = "https://wdsync.mteacase.dpdns.org";
const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;

export interface CloudSyncMeta {
  revision: number;
  updatedAt: number;
  schemaVersion: number;
  payloadBytes: number;
  sha256: string;
  deviceName: string;
  clientPlatform: "android" | "web" | "unknown";
  hasPrev: boolean;
  prevRevision: number | null;
  prevUpdatedAt: number | null;
}

export type MetaResult =
  | { kind: "found"; meta: CloudSyncMeta }
  | { kind: "not_found" }
  | { kind: "error"; status: number; code?: string; message: string };

export type SnapshotResult<T = Record<string, unknown>> =
  | { kind: "found"; meta: CloudSyncMeta; snapshot: T }
  | { kind: "not_found" }
  | { kind: "error"; status: number; code?: string; message: string };

export type PushResult<T = Record<string, unknown>> =
  | { kind: "ok"; meta: CloudSyncMeta }
  | { kind: "conflict"; meta: CloudSyncMeta | null; snapshot: T | null }
  | { kind: "error"; status: number; code?: string; message: string };

export type RollbackResult<T = Record<string, unknown>> =
  | { kind: "ok"; meta: CloudSyncMeta; snapshot: T }
  | { kind: "no_previous" }
  | { kind: "conflict"; meta: CloudSyncMeta | null }
  | { kind: "error"; status: number; code?: string; message: string };

function getWebDeviceName(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome"
    : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS"
    : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : "Web";
  return `${browser} / ${os}`.slice(0, 64);
}

export class WordDrillSyncClient {
  private readonly baseUrl: string;
  private readonly deviceName: string;

  constructor(baseUrl = DEFAULT_SYNC_BASE_URL, deviceName = getWebDeviceName()) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.deviceName = deviceName.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 64) || "Web";
  }

  private async request(
    syncCode: string,
    method: "GET" | "PUT" | "POST",
    endpoint: "meta" | "snapshot" | "rollback",
    payload?: unknown,
    timeoutMs = 20_000,
  ): Promise<{ ok: true; status: number; data: any } | { ok: false; status: number; code?: string; message: string; data?: any }> {
    const code = normalizeSyncCode(syncCode);
    if (!code) return { ok: false, status: 0, code: "INVALID_SYNC_CODE", message: "同步码格式不正确" };

    const headers: Record<string, string> = {
      Authorization: `Bearer ${code}`,
      "X-WordDrill-Client": "web",
      "X-WordDrill-Device": this.deviceName,
    };

    let body: string | undefined;
    if (payload !== undefined) {
      body = JSON.stringify(payload);
      const byteLength = new TextEncoder().encode(body).byteLength;
      if (byteLength > MAX_PAYLOAD_BYTES) {
        return { ok: false, status: 413, code: "PAYLOAD_TOO_LARGE", message: "同步数据超过 5 MiB 上限" };
      }
      headers["Content-Type"] = "application/json; charset=utf-8";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/api/v1/sync/${endpoint}`, {
        method,
        headers,
        body,
        cache: "no-store",
        signal: controller.signal,
      });
      const text = await res.text();
      let data: any = {};
      try { data = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
      if (res.ok) return { ok: true, status: res.status, data };
      return {
        ok: false,
        status: res.status,
        code: data?.error,
        message: data?.message || `同步请求失败 (${res.status})`,
        data,
      };
    } catch (err: any) {
      const msg = err?.name === "AbortError" ? "同步请求超时，请检查网络后重试" : "网络连接失败，请检查网络后重试";
      return { ok: false, status: 0, message: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  async getMeta(syncCode: string): Promise<MetaResult> {
    const res = await this.request(syncCode, "GET", "meta");
    if (res.ok) return { kind: "found", meta: res.data as CloudSyncMeta };
    if (res.status === 404 && res.code === "VAULT_NOT_FOUND") return { kind: "not_found" };
    return { kind: "error", status: res.status, code: res.code, message: res.message };
  }

  async getSnapshot<T = Record<string, unknown>>(syncCode: string): Promise<SnapshotResult<T>> {
    const res = await this.request(syncCode, "GET", "snapshot");
    if (res.ok) return { kind: "found", meta: res.data.meta, snapshot: res.data.snapshot };
    if (res.status === 404 && res.code === "VAULT_NOT_FOUND") return { kind: "not_found" };
    return { kind: "error", status: res.status, code: res.code, message: res.message };
  }

  async putSnapshot<T = Record<string, unknown>>(
    syncCode: string,
    baseRevision: number,
    snapshot: T,
    force = false,
  ): Promise<PushResult<T>> {
    const res = await this.request(syncCode, "PUT", "snapshot", { baseRevision, force, snapshot });
    if (res.ok) return { kind: "ok", meta: res.data.meta };
    if (res.status === 409) {
      return { kind: "conflict", meta: res.data?.meta ?? null, snapshot: res.data?.snapshot ?? null };
    }
    return { kind: "error", status: res.status, code: res.code, message: res.message };
  }

  async rollback<T = Record<string, unknown>>(
    syncCode: string,
    expectedRevision?: number,
  ): Promise<RollbackResult<T>> {
    const payload = expectedRevision && expectedRevision > 0 ? { expectedRevision } : {};
    const res = await this.request(syncCode, "POST", "rollback", payload);
    if (res.ok) return { kind: "ok", meta: res.data.meta, snapshot: res.data.snapshot };
    if (res.status === 404 && res.code === "NO_PREVIOUS_SNAPSHOT") return { kind: "no_previous" };
    if (res.status === 409) return { kind: "conflict", meta: res.data?.meta ?? null };
    return { kind: "error", status: res.status, code: res.code, message: res.message };
  }
}
```

### 7.2 冲突合并函数参考实现（`mergeSnapshot.ts`）

```ts
// 按第 6 节规范把 remote 合并进 local，返回新的完整 Snapshot v3
export function mergeSnapshots(local: any, remote: any): any {
  const norm = (w: string) => (w ?? "").trim().toLowerCase();

  // 1. books：按词库名与单词（忽略大小写）合并
  const booksMap = new Map<string, any>();
  for (const b of local.books ?? []) {
    booksMap.set((b.name ?? "").trim(), { ...b, words: [...(b.words ?? [])] });
  }
  for (const rb of remote.books ?? []) {
    const name = (rb.name ?? "").trim() || "导入词库";
    if (!booksMap.has(name)) {
      booksMap.set(name, { name, words: [...(rb.words ?? [])] });
      continue;
    }
    const target = booksMap.get(name)!;
    const wordMap = new Map<string, any>(target.words.map((w: any) => [norm(w.w), w]));
    for (const rw of rb.words ?? []) {
      const key = norm(rw.w);
      if (!key) continue;
      const existing = wordMap.get(key);
      if (!existing) {
        const copy = { ...rw };
        target.words.push(copy);
        wordMap.set(key, copy);
      } else {
        existing.star = Boolean(existing.star || rw.star);
        existing.block = Boolean(existing.block || rw.block);
        existing.known = Boolean(existing.known || rw.known);
        if (!existing.note && rw.note) existing.note = rw.note;
      }
    }
  }

  // 2. starred / blocked / known（并集）
  const unionWords = (a: string[] = [], b: string[] = []) => {
    const map = new Map<string, string>();
    for (const w of [...a, ...b]) {
      const k = norm(w);
      if (k && !map.has(k)) map.set(k, w.trim());
    }
    return [...map.values()];
  };
  const starred = unionWords(local.starred, remote.starred);
  const blocked = unionWords(local.blocked, remote.blocked);
  const known = unionWords(local.known, remote.known);
  const knownSet = new Set(known.map(norm));

  // 3. review：lastAt 较新胜出，同时剔除 known 词
  const reviewMap = new Map<string, any>();
  for (const r of [...(local.review ?? []), ...(remote.review ?? [])]) {
    const k = norm(r.w);
    if (!k || knownSet.has(k)) continue;
    const prev = reviewMap.get(k);
    if (!prev || (r.lastAt ?? 0) > (prev.lastAt ?? 0)) reviewMap.set(k, { ...r });
  }

  // 4. mistakes：wrong/lastAt 取大，streak/mode 取 lastAt 较新，剔除 known 词
  const mistakeMap = new Map<string, any>();
  for (const m of local.mistakes ?? []) {
    const k = norm(m.w);
    if (k && !knownSet.has(k)) mistakeMap.set(k, { ...m });
  }
  for (const m of remote.mistakes ?? []) {
    const k = norm(m.w);
    if (!k || knownSet.has(k)) continue;
    const prev = mistakeMap.get(k);
    if (!prev) {
      mistakeMap.set(k, { ...m });
    } else {
      const takeRemote = (m.lastAt ?? 0) > (prev.lastAt ?? 0);
      mistakeMap.set(k, {
        w: prev.w,
        wrong: Math.max(prev.wrong ?? 0, m.wrong ?? 0),
        lastAt: Math.max(prev.lastAt ?? 0, m.lastAt ?? 0),
        streak: takeRemote ? (m.streak ?? 0) : (prev.streak ?? 0),
        mode: takeRemote ? (m.mode ?? prev.mode) : prev.mode,
      });
    }
  }

  // 5. phraseProgress：count/lastAt 取大，starred 取 OR，streak 取 lastAt 较新
  const phraseMap = new Map<string, any>();
  for (const p of local.phraseProgress ?? []) {
    if (p.phraseKey) phraseMap.set(p.phraseKey, { ...p });
  }
  for (const p of remote.phraseProgress ?? []) {
    if (!p.phraseKey) continue;
    const prev = phraseMap.get(p.phraseKey);
    if (!prev) {
      phraseMap.set(p.phraseKey, { ...p });
    } else {
      const takeRemote = (p.lastAt ?? 0) >= (prev.lastAt ?? 0);
      phraseMap.set(p.phraseKey, {
        ...prev,
        correctCount: Math.max(prev.correctCount ?? 0, p.correctCount ?? 0),
        wrongCount: Math.max(prev.wrongCount ?? 0, p.wrongCount ?? 0),
        streak: takeRemote ? (p.streak ?? 0) : (prev.streak ?? 0),
        starred: Boolean(prev.starred || p.starred),
        lastAt: Math.max(prev.lastAt ?? 0, p.lastAt ?? 0),
      });
    }
  }

  // 6. daily：按日期取最大 answered / correct
  const dailyMap = new Map<string, { d: string; a: number; c: number }>();
  for (const d of [...(local.daily ?? []), ...(remote.daily ?? [])]) {
    if (!d.d) continue;
    const prev = dailyMap.get(d.d);
    dailyMap.set(d.d, {
      d: d.d,
      a: Math.max(prev?.a ?? 0, d.a ?? 0),
      c: Math.max(prev?.c ?? 0, d.c ?? 0),
    });
  }

  // 7. practice：times / lastAt 取大
  const practiceMap = new Map<string, any>();
  for (const p of [...(local.practice ?? []), ...(remote.practice ?? [])]) {
    const k = norm(p.w);
    if (!k) continue;
    const prev = practiceMap.get(k);
    practiceMap.set(k, {
      w: prev?.w ?? p.w,
      times: Math.max(prev?.times ?? 0, p.times ?? 0),
      lastAt: Math.max(prev?.lastAt ?? 0, p.lastAt ?? 0),
    });
  }

  // 8. notes：本地为空时采用云端，本地已有时保留本地
  const noteMap = new Map<string, { w: string; note: string }>();
  for (const n of local.notes ?? []) {
    const k = norm(n.w);
    if (k && n.note?.trim()) noteMap.set(k, { w: n.w, note: n.note.trim() });
  }
  for (const n of remote.notes ?? []) {
    const k = norm(n.w);
    if (k && n.note?.trim() && !noteMap.has(k)) noteMap.set(k, { w: n.w, note: n.note.trim() });
  }

  // 9. achievements：按 key 取并集
  const achMap = new Map<string, { key: string; unlockedAt: number }>();
  for (const a of [...(local.achievements ?? []), ...(remote.achievements ?? [])]) {
    if (a.key && !achMap.has(a.key)) achMap.set(a.key, { key: a.key, unlockedAt: a.unlockedAt ?? Date.now() });
  }

  // 10. settings：按 settingsUpdatedAt 较新者胜出（字段级合并保留未覆盖项）
  const localTs = local.settingsUpdatedAt ?? 0;
  const remoteTs = remote.settingsUpdatedAt ?? 0;
  const useRemoteSettings = remote.settings && (remoteTs > localTs || (localTs === 0 && remoteTs === 0));
  const settings = useRemoteSettings
    ? { ...(local.settings ?? {}), ...(remote.settings ?? {}) }
    : { ...(remote.settings ?? {}), ...(local.settings ?? {}) };
  const settingsUpdatedAt = Math.max(localTs, remoteTs);

  return {
    format: "worddrill-backup",
    version: 3,
    exportedAt: Date.now(),
    settingsUpdatedAt,
    settings,
    books: [...booksMap.values()],
    mistakes: [...mistakeMap.values()],
    starred,
    known,
    blocked,
    daily: [...dailyMap.values()].sort((x, y) => x.d.localeCompare(y.d)),
    phraseProgress: [...phraseMap.values()],
    review: [...reviewMap.values()],
    practice: [...practiceMap.values()],
    notes: [...noteMap.values()],
    achievements: [...achMap.values()],
  };
}
```

---

## 8. 5 分钟联调与跨端验收清单

### 8.1 浏览器 DevTools Console 快速冒烟测试

直接在任意网页的控制台粘贴运行，验证 CORS 与全链路（请把 `CODE` 换成随机生成的测试码）：

```js
(async () => {
  const BASE = "https://wdsync.mteacase.dpdns.org";
  const CODE = "WD-TEST-2345-6789-ABCD-EFGH"; // 测试完可丢弃
  const h = {
    Authorization: `Bearer ${CODE}`,
    "Content-Type": "application/json; charset=utf-8",
    "X-WordDrill-Client": "web",
    "X-WordDrill-Device": "DevTools SmokeTest",
  };

  console.log("1. health:", await (await fetch(`${BASE}/api/v1/health`)).json());

  const put1 = await fetch(`${BASE}/api/v1/sync/snapshot`, {
    method: "PUT",
    headers: h,
    body: JSON.stringify({
      baseRevision: 0,
      force: true,
      snapshot: {
        format: "worddrill-backup",
        version: 3,
        exportedAt: Date.now(),
        settingsUpdatedAt: Date.now(),
        settings: { dailyGoal: 30, accent: "US", themeMode: "SYSTEM" },
        books: [], mistakes: [], starred: ["abandon"], known: [], blocked: [],
        daily: [], phraseProgress: [], review: [], practice: [],
        notes: [{ w: "abandon", note: "来自 Web 端联调测试 🎉" }],
        achievements: [],
      },
    }),
  });
  console.log("2. PUT:", put1.status, await put1.json());

  const get1 = await fetch(`${BASE}/api/v1/sync/snapshot`, { headers: h });
  console.log("3. GET:", get1.status, await get1.json());
})();
```

### 8.2 与 Android v2.0.0 联调必测用例

1. **Android 开启同步 → Web 绑定**：Android「我的 → 云同步」生成同步码并上传 → Web 输入同步码，确认无数据时直接无感恢复全部学习记录、星标、错题、笔记与配色/目标偏好。
2. **Web 修改 → Android 自动拉取**：Web 收藏一个新词并写一条中文笔记，等待 4 秒自动推送 → Android 切回前台或点「立即同步」，确认词条星标与笔记准确出现。
3. **单端删除生效**：Android 取消收藏某词并推送 → Web 无本地未提交改动（`!dirty`）时点「立即同步」，确认 Web 端该词也变为未收藏（整包替换生效）。
4. **双端并发修改（`409` 合并）**：同时断开同步或并发修改（Android 标星词 A、Web 标星词 B）→ 后推送的一端收到 `409` 并自动合并重试，最终双端同时拥有 A 和 B。
5. **一键回滚**：在 Web 或 Android 触发「回滚云端到上一版本」，确认 `revision` 递增且内容恢复到上一次提交前；再次回滚可反悔回到刚刚的版本。
6. **未实现字段透传检查**：Android 端存在 `phraseProgress`、`achievements` 或自建 `books` → Web 端做一次正常修改并推送 → Android 拉取后确认上述字段**没有丢失**。
