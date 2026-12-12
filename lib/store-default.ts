// The store a process gets unless it sets one (lib/store.ts). The add-on's bundle swaps this file
// for addon/src/anki/store.ts, so none of this reaches Anki's window.

import { config } from "./config";
import { blobStore, blobStoreOn } from "./store-blob";
import { diskStore } from "./store-disk";
import type { Store } from "./store";

export const defaultStore = (): Store => (blobStoreOn() ? blobStore : diskStore(config.jobsDir));
