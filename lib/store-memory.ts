// A store that keeps files in memory, for tests (setStore(memoryStore())).

import type { Store } from "./store";

export function memoryStore(): Store {
  const files = new Map<string, Uint8Array>();
  return {
    async put(key, data) {
      files.set(key, typeof data === "string" ? new TextEncoder().encode(data) : data.slice());
    },
    async get(key) {
      return files.get(key)?.slice() ?? null;
    },
    async delete(key) {
      files.delete(key);
    },
    async deleteFolder(prefix) {
      for (const key of [...files.keys()]) if (key.startsWith(`${prefix}/`)) files.delete(key);
    },
  };
}
