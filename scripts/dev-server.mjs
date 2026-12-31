import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { createMemoryBlobAdapter } from "../src/blob-adapter.mjs";
import { handleSyncRequest } from "../src/sync-core.mjs";

const store = createMemoryBlobAdapter();
const page = await readFile(new URL("../public/index.html", import.meta.url));
const port = Number(process.env.PORT || 8787);

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && ["/", "/index.html"].includes(url.pathname)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(page);
    }
    const init = { method: req.method, headers: req.headers };
    if (!["GET", "HEAD"].includes(req.method)) {
      // Cancelling an oversized body must leave the socket open for the 413.
      init.body = Readable.toWeb(Readable.from(req.iterator({ destroyOnReturn: false }), { objectMode: false }));
      init.duplex = "half";
    }
    const response = await handleSyncRequest(new Request(url, init), { store, env: process.env });
    req.resume();
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log("WordDrill Cloud Sync (memory) http://127.0.0.1:" + server.address().port);
});
