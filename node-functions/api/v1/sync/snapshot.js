import { createEdgeOneBlobAdapter } from "../../../../src/blob-adapter.mjs";
import { handleSyncRequest } from "../../../../src/sync-core.mjs";

export async function onRequest(context) {
  const store = await createEdgeOneBlobAdapter(context.env);
  return handleSyncRequest(context.request, { store, env: context.env });
}
