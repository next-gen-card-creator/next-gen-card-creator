// The online store: a private Vercel Blob store (Vercel can't keep files between requests), used
// whenever BLOB_READ_WRITE_TOKEN is set. Also what only the website needs of it: whether it's on
// (large files then go straight to it) and the nightly clean-up.

import { BlobNotFoundError, del, get, list, put } from "@vercel/blob";
import type { Store } from "./store";

export const blobStoreOn = () => !!process.env.BLOB_READ_WRITE_TOKEN;

export const blobStore: Store = {
  async put(key, data, contentType) {
    await put(key, typeof data === "string" ? data : Buffer.from(data), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType,
    });
  },
  async get(key) {
    try {
      const result = await get(key, { access: "private", useCache: false });
      if (!result || result.statusCode !== 200) return null;
      return new Uint8Array(await new Response(result.stream).arrayBuffer());
    } catch (e) {
      if (e instanceof BlobNotFoundError) return null;
      throw e;
    }
  },
  async delete(key) {
    await del(key);
  },
  async deleteFolder(prefix) {
    let cursor: string | undefined;
    do {
      const page = await list({ prefix: `${prefix}/`, cursor, limit: 1000 });
      if (page.blobs.length) await del(page.blobs.map((b) => b.pathname));
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  },
};

/** Deletes everything older than `maxAgeMs` (online only; the nightly clean-up uses this). */
export async function deleteOlderThan(maxAgeMs: number): Promise<number> {
  if (!blobStoreOn()) return 0;
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await list({ cursor, limit: 1000 });
    const old = page.blobs.filter((b) => b.uploadedAt.getTime() < cutoff).map((b) => b.pathname);
    if (old.length) {
      await del(old);
      removed += old.length;
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return removed;
}
