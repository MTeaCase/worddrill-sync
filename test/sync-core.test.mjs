import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { handleSyncRequest, normalizeSyncCode, deriveVaultId, MAX_PAYLOAD_BYTES } from "../src/sync-core.mjs";
import { createMemoryBlobAdapter } from "../src/blob-adapter.mjs";

const code = "WD-ABCD-EFGH-JKLM-NPQR-STUV";
const other = "WD-2345-6789-ABCD-EFGH-JKLM";
const first = { format: "worddrill-backup", version: 3, settings: { goal: 10 }, settingsUpdatedAt: 100, notes: [{ w: "cat", note: "猫" }] };
const second = { ...first, settings: { goal: 20 }, settingsUpdatedAt: 200 };
const hash = value => createHash("sha256").update(value).digest("hex");

function client(store = createMemoryBlobAdapter(), token = code, env = {}) {
  function send(method, path, body, headers = {}) {
    return handleSyncRequest(new Request("https://sync.test/api/v1/" + path, {
      method, body, headers: {
        ...(token && { Authorization: "Bearer " + token }),
        ...(body != null && { "Content-Type": "application/json" }),
        ...headers,
      },
    }), { store, env });
  }
  return {
    send,
    meta: () => send("GET", "sync/meta"),
    get: () => send("GET", "sync/snapshot"),
    put: (baseRevision, snapshot, force = false, headers) =>
      send("PUT", "sync/snapshot", JSON.stringify({ baseRevision, snapshot, force }), headers),
    rollback: expectedRevision => send("POST", "sync/rollback", JSON.stringify({ expectedRevision })),
  };
}

async function check(response, status = 200, error) {
  const res = await response;
  assert.equal(res.status, status);
  const data = await res.json();
  if (error) {
    assert.equal(data.error, error);
    assert.ok(data.message);
  }
  return data;
}

for (const origin of ["*", "https://app.test"]) {
  test("public health and unauthenticated preflight with origin " + origin, async () => {
    const api = client(undefined, null, origin === "*" ? {} : { CORS_ORIGIN: origin });
    const health = await api.send("GET", "health");
    assert.equal(health.headers.get("access-control-allow-origin"), origin);
    assert.equal(health.headers.get("cache-control"), "no-store");
    const { timestamp, ...info } = await check(health);
    assert.ok(Number.isInteger(timestamp));
    assert.deepEqual(info, { ok: true, service: "worddrill-sync", version: 1, storage: "memory" });
    const res = await api.send("OPTIONS", "sync/snapshot", undefined, {
      Origin: "https://app.test", "Access-Control-Request-Method": "PUT",
    });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    assert.equal(res.headers.get("access-control-allow-origin"), origin);
    assert.equal(res.headers.get("access-control-allow-methods"), "GET, PUT, POST, OPTIONS");
    assert.equal(res.headers.get("access-control-allow-headers"),
      "Authorization, Content-Type, Content-Encoding, X-WordDrill-Client, X-WordDrill-Device");
  });
}

test("equivalent sync codes share a canonical vault ID", () => {
  for (const raw of [code, code.toLowerCase(), " wd abcd efgh jklm npqr stuv ", code.replaceAll("-", "")]) {
    assert.equal(normalizeSyncCode(raw), code);
  }
  assert.equal(deriveVaultId(code), hash("worddrill-sync-v1:" + code));
  assert.notEqual(deriveVaultId(code), deriveVaultId(other));
});

test("reject invalid prefix, length, alphabet and fewer than six distinct symbols", () => {
  for (const raw of [null, 42, code.replace("WD", "DW"), code.slice(0, -1), code + "A",
    "WD-AAAA-AAAA-AAAA-AAAA-AAAA", "WD-ABCDEABCDEABCDEABCDE",
    ...[..."0O1I"].map(c => code.replace("A", c))]) {
    assert.equal(normalizeSyncCode(raw), null, String(raw));
  }
  assert.ok(normalizeSyncCode("WD-ABCDEABCDEABCDEABCDF"));
});

test("routing and bearer authentication", async () => {
  const api = client(undefined, null);
  await check(api.meta(), 401, "INVALID_SYNC_CODE");
  await check(client(undefined, "bad").get(), 401, "INVALID_SYNC_CODE");
  await check(api.send("GET", "sync/meta", undefined, { Authorization: "Basic " + code }), 401, "INVALID_SYNC_CODE");
  await check(api.send("GET", "unknown"), 404, "NOT_FOUND");
  await check(api.send("POST", "sync/snapshot"), 405, "METHOD_NOT_ALLOWED");
});

test("create, read and update with exact metadata and one previous revision", async () => {
  const api = client();
  await check(api.meta(), 404, "VAULT_NOT_FOUND");
  await check(api.get(), 404, "VAULT_NOT_FOUND");
  const { ok, meta } = await check(api.put(0, first, false, {
    "X-WordDrill-Client": "Android", "X-WordDrill-Device": "Pixel",
  }));
  assert.equal(ok, true);
  assert.ok(Number.isInteger(meta.updatedAt));
  assert.deepEqual(meta, {
    revision: 1, updatedAt: meta.updatedAt, schemaVersion: 3,
    payloadBytes: Buffer.byteLength(JSON.stringify(first)), sha256: hash(JSON.stringify(first)),
    deviceName: "Pixel", clientPlatform: "android", hasPrev: false, prevRevision: null, prevUpdatedAt: null,
  });
  assert.deepEqual(await check(api.meta()), meta);
  assert.deepEqual(await check(api.get()), { meta, snapshot: first });
  const { meta: next } = await check(api.put(1, second));
  assert.equal(next.revision, 2);
  assert.equal(next.hasPrev, true);
  assert.equal(next.prevRevision, 1);
  assert.equal(next.prevUpdatedAt, meta.updatedAt);
  assert.deepEqual(await check(api.get()), { meta: next, snapshot: second });
});

test("stale write returns current state unchanged, force advances from current revision", async () => {
  const api = client();
  const { meta } = await check(api.put(0, first));
  const conflict = await check(api.put(0, second), 409, "REVISION_CONFLICT");
  assert.deepEqual(conflict.meta, meta);
  assert.deepEqual(conflict.snapshot, first);
  assert.deepEqual(await check(api.get()), { meta, snapshot: first });
  const result = await check(api.put(0, second, true));
  assert.equal(result.meta.revision, 2);
  assert.equal(result.meta.prevRevision, 1);
  assert.deepEqual(await check(api.get()), { meta: result.meta, snapshot: second });
});

test("concurrent creates within one instance have one winner", async () => {
  const api = client();
  const responses = await Promise.all([api.put(0, first), api.put(0, second)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const conflict = await check(responses.find(r => r.status === 409), 409, "REVISION_CONFLICT");
  assert.deepEqual(conflict.snapshot, (await check(api.get())).snapshot);
});

test("gzip PUT stores decoded JSON", async () => {
  const api = client();
  const body = gzipSync(JSON.stringify({ baseRevision: 0, snapshot: first }));
  const { meta } = await check(api.send("PUT", "sync/snapshot", body, { "Content-Encoding": "gzip" }));
  assert.deepEqual(await check(api.get()), { meta, snapshot: first });
});

test("supports Buffer, string, and arrayBuffer-only request bodies", async () => {
  const payload = JSON.stringify({ baseRevision: 0, snapshot: first });
  const baseHeaders = new Headers({
    Authorization: "Bearer " + code,
    "Content-Type": "application/json",
  });
  for (const fakeReq of [
    { method: "PUT", url: "https://sync.test/api/v1/sync/snapshot", headers: baseHeaders, body: Buffer.from(payload) },
    { method: "PUT", url: "https://sync.test/api/v1/sync/snapshot", headers: baseHeaders, body: payload },
    {
      method: "PUT",
      url: "https://sync.test/api/v1/sync/snapshot",
      headers: baseHeaders,
      body: null,
      async arrayBuffer() {
        const buf = Buffer.from(payload);
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
    },
  ]) {
    const store = createMemoryBlobAdapter();
    const res = await handleSyncRequest(fakeReq, { store, env: {} });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.meta.revision, 1);
  }
});

test("limit applies to raw bytes and inflated JSON, inclusive at 5 MiB", async () => {
  const api = client();
  assert.equal(MAX_PAYLOAD_BYTES, 5 * 1024 * 1024);
  const json = JSON.stringify({ baseRevision: 0, snapshot: first });
  const exact = json + " ".repeat(MAX_PAYLOAD_BYTES - Buffer.byteLength(json));
  const large = exact + " ";
  await check(api.send("PUT", "sync/snapshot", large), 413, "PAYLOAD_TOO_LARGE");
  const zipped = gzipSync(large);
  assert.ok(zipped.length < MAX_PAYLOAD_BYTES);
  await check(api.send("PUT", "sync/snapshot", zipped, { "Content-Encoding": "gzip" }), 413, "PAYLOAD_TOO_LARGE");
  await check(api.put(0, first, false, { "Content-Length": String(MAX_PAYLOAD_BYTES + 1) }), 413, "PAYLOAD_TOO_LARGE");
  await check(api.send("PUT", "sync/snapshot", exact));
});

test("malformed or invalid uploads leave the vault empty", async () => {
  const api = client();
  for (const body of ["{", "null", "[]", "{}", ""]) {
    await check(api.send("PUT", "sync/snapshot", body), 400, "INVALID_BODY");
  }
  for (const encoding of ["gzip", "br"]) {
    await check(api.send("PUT", "sync/snapshot", "bad", { "Content-Encoding": encoding }), 400, "INVALID_BODY");
  }
  for (const revision of [-1, 0.5, "0"]) await check(api.put(revision, first), 400, "INVALID_BODY");
  await check(api.put(0, { format: "other" }), 400, "INVALID_BODY");
  await check(api.get(), 404, "VAULT_NOT_FOUND");
});

test("rollback guards revision and exchanges latest and previous on every success", async () => {
  const api = client();
  await check(api.rollback(0), 404, "NO_PREVIOUS_SNAPSHOT");
  await check(api.put(0, first));
  await check(api.rollback(1), 404, "NO_PREVIOUS_SNAPSHOT");
  const { meta } = await check(api.put(1, second));
  const conflict = await check(api.rollback(1), 409, "REVISION_CONFLICT");
  assert.deepEqual(conflict.meta, meta);
  assert.ok(!("snapshot" in conflict));
  assert.deepEqual(await check(api.get()), { meta, snapshot: second });
  for (const [revision, snapshot] of [[2, first], [3, second]]) {
    const result = await check(api.rollback(revision));
    assert.equal(result.ok, true);
    assert.equal(result.meta.revision, revision + 1);
    assert.equal(result.meta.hasPrev, true);
    assert.equal(result.meta.prevRevision, revision);
    assert.deepEqual(result.snapshot, snapshot);
    assert.deepEqual(await check(api.get()), { meta: result.meta, snapshot });
  }
});

test("vaults isolate latest and previous data even on a shared store", async () => {
  const store = createMemoryBlobAdapter();
  const a = client(store);
  const b = client(store, other);
  await check(a.put(0, first));
  assert.deepEqual((await check(client(store, code.toLowerCase()).get())).snapshot, first);
  await check(b.get(), 404, "VAULT_NOT_FOUND");
  const { meta } = await check(b.put(0, second));
  await check(a.put(1, second));
  await check(b.rollback(1), 404, "NO_PREVIOUS_SNAPSHOT");
  await check(a.rollback(2));
  assert.deepEqual((await check(a.get())).snapshot, first);
  assert.deepEqual(await check(b.get()), { meta, snapshot: second });
});
