export async function createEdgeOneBlobAdapter(env) {
  const { getStore } = await import("@edgeone/pages-blob");
  const store = await getStore({
    name: env?.BLOB_STORE_NAME || "worddrill-sync",
    consistency: "strong",
  });

  return {
    kind: "edgeone-blob",
    async getJson(key) {
      let text;
      try {
        text = await store.get(key, { type: "text", consistency: "strong" });
      } catch (err) {
        if ([err?.status, err?.statusCode, err?.response?.status, err?.code, err?.name]
          .some(value => /^(404|NotFound(Error)?|NOT_FOUND|NoSuchKey)$/i.test(value))
          || /\b404\b/i.test(err?.message)) return null;
        throw err;
      }
      return text == null || !text.trim() ? null : JSON.parse(text);
    },
    async setJson(key, value) {
      await store.set(key, JSON.stringify(value));
    },
    async delete(key) {
      await store.delete(key);
    },
  };
}

export function createMemoryBlobAdapter() {
  const data = new Map();
  return {
    kind: "memory",
    async getJson(key) {
      return structuredClone(data.get(key) ?? null);
    },
    async setJson(key, value) {
      data.set(key, structuredClone(value));
    },
    async delete(key) {
      data.delete(key);
    },
  };
}
