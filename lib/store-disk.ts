// A store of plain files: on your own computer (config.jobsDir()), and for the Claude Desktop
// extension, which works in the add-on's user_files folder.

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Store } from "./store";

/** Files under `root()`, asked again for every file, so the folder can move while the process runs. */
export function diskStore(root: () => string): Store {
  const file = (key: string) => path.join(root(), ...key.split("/"));
  return {
    async put(key, data) {
      const target = file(key);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, data);
    },
    async get(key) {
      try {
        return new Uint8Array(await readFile(file(key)));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    async delete(key) {
      await rm(file(key), { force: true });
    },
    async deleteFolder(prefix) {
      await rm(file(prefix), { recursive: true, force: true });
    },
  };
}
