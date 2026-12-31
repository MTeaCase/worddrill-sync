import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

export const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;
export const SYNC_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function normalizeSyncCode(raw) {
  if (typeof raw !== "string") return null;
  const code = raw.replace(/[\s-]/g, "").toUpperCase();
  if (!/^WD[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{20}$/.test(code)) return null;
  const body = code.slice(2);
  if (new Set(body).size < 6) return null;
  return "WD-" + body.match(/.{4}/g).join("-");
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function deriveVaultId(canonicalCode) {
  return sha256("worddrill-sync-v1:" + canonicalCode);
}

function sanitizeHeader(value, max) {
  return (value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim().slice(0, max);
}

function sanitizePlatform(value) {
  const platform = sanitizeHeader(value, 32).toLowerCase();
  return ["web", "android"].includes(platform) ? platform : "unknown";
}

class TooLarge extends Error {}

function toBytes(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  throw new Error("Unsupported body chunk");
}

async function* iterRequestBytes(request) {
  const body = request.body;
  if (body instanceof Uint8Array || body instanceof ArrayBuffer || ArrayBuffer.isView(body) || typeof body === "string") {
    const bytes = toBytes(body);
    if (bytes.byteLength > 0) yield bytes;
    return;
  }
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value != null) {
          const bytes = toBytes(value);
          if (bytes.byteLength > 0) yield bytes;
        }
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  if (body && typeof body[Symbol.asyncIterator] === "function") {
    for await (const chunk of body) {
      if (chunk != null) {
        const bytes = toBytes(chunk);
        if (bytes.byteLength > 0) yield bytes;
      }
    }
    return;
  }
  if (typeof request.arrayBuffer === "function") {
    const buf = await request.arrayBuffer();
    if (buf && buf.byteLength > 0) yield new Uint8Array(buf);
    return;
  }
  if (typeof request.text === "function") {
    const txt = await request.text();
    if (txt) yield Buffer.from(txt, "utf8");
  }
}

async function readBody(request, optional) {
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding && !["gzip", "identity"].includes(encoding)) throw new Error();
  if (Number(request.headers.get("content-length")) > MAX_PAYLOAD_BYTES) throw new TooLarge();

  let raw = 0;
  const rawChunks = [];
  for await (const chunk of iterRequestBytes(request)) {
    raw += chunk.byteLength;
    if (raw > MAX_PAYLOAD_BYTES) throw new TooLarge();
    rawChunks.push(chunk);
  }
  if (!raw) {
    if (optional) return {};
    throw new Error();
  }

  let plainBuffer;
  if (encoding === "gzip") {
    const rawBuffer = Buffer.concat(rawChunks);
    if (rawBuffer.byteLength >= 2 && rawBuffer[0] === 0x1f && rawBuffer[1] === 0x8b) {
      let size = 0;
      const out = [];
      async function* single() {
        yield rawBuffer;
      }
      async function collect(stream) {
        for await (const chunk of stream) {
          size += chunk.byteLength;
          if (size > MAX_PAYLOAD_BYTES) throw new TooLarge();
          out.push(chunk);
        }
      }
      await pipeline(single, createGunzip(), collect);
      plainBuffer = Buffer.concat(out);
    } else {
      // Some reverse proxies (e.g. edge gateways) transparently gunzip while keeping the header.
      plainBuffer = rawBuffer;
    }
  } else {
    plainBuffer = Buffer.concat(rawChunks);
  }

  const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plainBuffer));
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
  return body;
}

// Keep reads and writes ordered within one warm function instance.
const pending = new Map();
async function inOrder(id, operation) {
  const previous = pending.get(id);
  let release;
  const next = new Promise(resolve => { release = resolve; });
  pending.set(id, next);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (pending.get(id) === next) pending.delete(id);
  }
}

const health = "/api/v1/health";
const metaPath = "/api/v1/sync/meta";
const snapshotPath = "/api/v1/sync/snapshot";
const rollbackPath = "/api/v1/sync/rollback";
const routes = new Map([
  [health, ["GET"]], [metaPath, ["GET"]],
  [snapshotPath, ["GET", "PUT"]], [rollbackPath, ["POST"]],
]);

export async function handleSyncRequest(request, { store, env }) {
  const headers = {
    "Access-Control-Allow-Origin": env?.CORS_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Content-Encoding, X-WordDrill-Client, X-WordDrill-Device",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const json = (data, status = 200) => Response.json(data, { status, headers });
  const fail = (status, error, message, extra) => json({ error, message, ...extra }, status);
  const { method } = request;
  if (method === "OPTIONS") return new Response(null, { status: 204, headers });
  const path = new URL(request.url).pathname;
  if (!routes.has(path)) return fail(404, "NOT_FOUND", "接口不存在");
  if (!routes.get(path).includes(method)) return fail(405, "METHOD_NOT_ALLOWED", "请求方法不支持");
  if (path === health) {
    return json({ ok: true, service: "worddrill-sync", version: 1,
      storage: store.kind, timestamp: Date.now() });
  }

  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
  const code = normalizeSyncCode(bearer?.[1]);
  if (!code) return fail(401, "INVALID_SYNC_CODE", "同步码无效或格式不正确");

  let body;
  if (method !== "GET") {
    try {
      body = await readBody(request, path === rollbackPath);
    } catch (err) {
      if (err instanceof TooLarge) return fail(413, "PAYLOAD_TOO_LARGE", "请求体超过 5 MiB");
      return fail(400, "INVALID_BODY", "请求体格式无效");
    }
    if (method === "PUT") {
      const { baseRevision, snapshot } = body;
      if (!Number.isInteger(baseRevision) || baseRevision < 0 ||
          !snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) ||
          snapshot.format !== "worddrill-backup") {
        return fail(400, "INVALID_BODY", "版本号或快照格式无效");
      }
    }
  }

  const prefix = "vaults/" + deriveVaultId(code) + "/";
  const metaKey = prefix + "meta.json";
  const revKey = rev => prefix + "revs/rev-" + rev + ".json";
  const missing = () => fail(404, "VAULT_NOT_FOUND", "云端暂无同步数据");

  try {
    return await inOrder(prefix, async () => {
      const meta = await store.getJson(metaKey);
      const currentLatestKey = meta?.latestKey || (prefix + "latest.json");
      const currentPrevKey = meta?.prevKey || (prefix + "prev.json");
      const publicMeta = raw => {
        if (!raw) return null;
        const { latestKey: _l, prevKey: _p, ...rest } = raw;
        return rest;
      };

      if (method === "GET") {
        if (!meta) return missing();
        if (path === metaPath) return json(publicMeta(meta));
        const snapshot = await store.getJson(currentLatestKey);
        return snapshot ? json({ meta: publicMeta(meta), snapshot }) : missing();
      }

      const revision = meta?.revision ?? 0;
      let snapshot;
      if (path === rollbackPath) {
        snapshot = meta?.hasPrev ? await store.getJson(currentPrevKey) : null;
        if (!meta?.hasPrev || !snapshot) {
          return fail(404, "NO_PREVIOUS_SNAPSHOT", "暂无可回滚的历史版本");
        }
        if (body.expectedRevision != null && body.expectedRevision !== revision) {
          return fail(409, "REVISION_CONFLICT", "云端版本已变化，请刷新后重试", { meta: publicMeta(meta) });
        }
      } else {
        if (!body.force && body.baseRevision !== revision) {
          return fail(409, "REVISION_CONFLICT", "云端已有更新版本", {
            meta: publicMeta(meta),
            snapshot: meta ? await store.getJson(currentLatestKey) : null,
          });
        }
        snapshot = body.snapshot;
      }

      // Write an immutable revision blob before atomically advancing meta.json.
      const nextRevision = revision + 1;
      const nextLatestKey = revKey(nextRevision);
      const serialized = JSON.stringify(snapshot);
      await store.setJson(nextLatestKey, snapshot);
      const hasPrev = Boolean(meta);
      const nextPrevKey = hasPrev ? currentLatestKey : null;
      const obsoleteKey = meta?.prevKey && meta.prevKey !== nextPrevKey && meta.prevKey !== nextLatestKey
        ? meta.prevKey
        : null;
      const storedMeta = {
        revision: nextRevision,
        updatedAt: Date.now(),
        schemaVersion: Number(snapshot.version) || 3,
        payloadBytes: Buffer.byteLength(serialized, "utf8"),
        sha256: sha256(serialized),
        deviceName: sanitizeHeader(request.headers.get("x-worddrill-device"), 64),
        clientPlatform: sanitizePlatform(request.headers.get("x-worddrill-client")),
        hasPrev,
        prevRevision: hasPrev ? meta.revision : null,
        prevUpdatedAt: hasPrev ? meta.updatedAt : null,
        latestKey: nextLatestKey,
        prevKey: nextPrevKey,
      };
      await store.setJson(metaKey, storedMeta);
      if (obsoleteKey) {
        await store.delete(obsoleteKey).catch(() => {});
      }
      const exposed = publicMeta(storedMeta);
      return json(path === rollbackPath ? { ok: true, meta: exposed, snapshot } : { ok: true, meta: exposed });
    });
  } catch {
    return fail(500, "SYNC_FAILED", "同步失败，请稍后重试");
  }
}
