// Where a lecture's files live (job.json, slide pictures, draft, uploads, exports). Keys look
// like "jobs/<id>/job.json".
//
// The store is chosen once per process. Left alone, it is the one lib/store-default.ts picks: a
// private Vercel Blob store online (BLOB_READ_WRITE_TOKEN set), plain files under
// config.jobsDir() otherwise. The add-on's bundle swaps that file for its own (Anki's user_files,
// through Python); the Claude Desktop extension and tests set theirs with setStore().

import { defaultStore } from "./store-default";

/** What every store does; the functions below add the key check and getText on top. */
export type Store = {
  put(key: string, data: Uint8Array | string, contentType?: string): Promise<void>;
  /** The file's bytes, or null if there is no such file. */
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  /** Deletes every file whose key starts with `prefix/`. */
  deleteFolder(prefix: string): Promise<void>;
};

let current: Store | null = null;

/** Uses `store` from now on, in place of the default. */
export function setStore(store: Store): void {
  current = store;
}

function store(): Store {
  return (current ??= defaultStore());
}

function checked(key: string): string {
  if (key.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Bad storage key");
  return key;
}

export async function putFile(key: string, data: Uint8Array | string, contentType?: string): Promise<void> {
  await store().put(checked(key), data, contentType);
}

/** The file's bytes, or null if there is no such file. */
export async function getFile(key: string): Promise<Uint8Array | null> {
  return store().get(checked(key));
}

export async function getText(key: string): Promise<string | null> {
  const data = await getFile(key);
  return data && new TextDecoder().decode(data);
}

export async function deleteFile(key: string): Promise<void> {
  await store().delete(checked(key));
}

/** Deletes every file whose key starts with `prefix/` (e.g. everything stored for one lecture). */
export async function deleteFolder(prefix: string): Promise<void> {
  await store().deleteFolder(checked(prefix));
}
