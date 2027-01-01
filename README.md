# WordDrill Cloud Sync (EdgeOne Makers)

面向 WordDrill Android 与 Web 端的轻量无账号云同步服务，基于腾讯云 **EdgeOne Makers** 原生 **Node Functions** 与 **Blob 强一致存储** 构建，零外部数据库依赖。

## 目录结构

```text
worddrill-sync/
├── edgeone.json                         # EdgeOne Makers 静态目录配置
├── package.json                         # 仅依赖 @edgeone/pages-blob
├── public/index.html                    # 服务状态与健康检查页
├── src/
│   ├── blob-adapter.mjs                 # EdgeOne Blob 强一致封装 + 本地内存适配
│   └── sync-core.mjs                    # 鉴权、gzip 解压限流、乐观锁与历史回滚核心
├── node-functions/api/v1/
│   ├── health.js                        # GET /api/v1/health
│   └── sync/
│       ├── meta.js                      # GET /api/v1/sync/meta
│       ├── snapshot.js                  # GET/PUT /api/v1/sync/snapshot
│       └── rollback.js                  # POST /api/v1/sync/rollback
├── scripts/dev-server.mjs               # 本地内存调试服务器
├── test/sync-core.test.mjs              # Node 原生单元测试
├── SYNC_PROTOCOL.md                     # Android & Web 完整联调协议
└── WEB_INTEGRATION.md                   # Web 端云同步接入指南（含 TS SDK 与自测脚本）
```

## 文档导航

- 线上正式服务地址：`https://wdsync.mteacase.dpdns.org`
- 协议规范：[`SYNC_PROTOCOL.md`](./SYNC_PROTOCOL.md)
- Web 端接入指南：[`WEB_INTEGRATION.md`](./WEB_INTEGRATION.md)

## 本地开发与测试

需要 Node.js >= 20（无需安装依赖即可运行测试与内存开发服务）：

```bash
# 运行全部单元测试
npm test

# 启动本地内存开发服务（默认 http://127.0.0.1:8787）
npm run dev
```

## 部署到 EdgeOne Makers

1. 将本目录推送到独立 Git 仓库，或在 EdgeOne Makers 控制台直接创建项目并关联该仓库（或使用 EdgeOne CLI 部署）。
2. 在 EdgeOne Makers 控制台确保项目已启用 **Blob 存储**（代码自动通过 `@edgeone/pages-blob` 访问默认命名空间 `worddrill-sync`，并强制 `consistency: "strong"`）。
3. 可选环境变量：
   - `BLOB_STORE_NAME`：自定义 Blob 命名空间名称（默认 `worddrill-sync`）
   - `CORS_ORIGIN`：允许跨域的 Web 端来源（默认 `*`，生产建议按需设置为 Web 端域名）
4. 部署完成后访问 `https://<你的域名>/api/v1/health`，确认返回 `{"ok":true,"storage":"edgeone-blob",...}`。
5. 将部署域名回填到 WordDrill Android 工程 `app/build.gradle.kts` 的 `BuildConfig.CLOUD_SYNC_URL` 字段即可打包发布。
