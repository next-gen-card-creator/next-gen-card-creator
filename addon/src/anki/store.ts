// lib/store-default.ts for the add-on: a lecture's files live in the add-on's user_files folder,
// which Anki keeps when the add-on updates. Same keys as the web version ("jobs/<id>/job.json").

import { fromBase64, toBase64 } from "../../../lib/base64";
import type { Store } from "../../../lib/store";
import { ask } from "./requests";

const ankiStore: Store = {
  async put(key, data) {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    await ask("putFile", { key, data: toBase64(bytes) });
  },
  async get(key) {
    const data = await ask("getFile", key);
    return data === null ? null : fromBase64(data);
  },
  async delete(key) {
    await ask("deleteFile", key);
  },
  async deleteFolder(prefix) {
    await ask("deleteFolder", prefix);
  },
};

export const defaultStore = (): Store => ankiStore;

// The bundle puts this file where lib/store-default.ts was (scripts/build-addon.mjs SWAPS).
void ({ defaultStore } satisfies typeof import("../../../lib/store-default"));
