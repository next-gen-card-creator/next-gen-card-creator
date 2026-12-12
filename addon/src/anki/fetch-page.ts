// lib/fetch-page.ts for the add-on: Anki's Python fetches the page, since a page in Anki's
// window can't read other sites.

import { fromBase64 } from "../../../lib/base64";
import type { FetchedPage } from "../../../lib/fetch-page";
import { ask } from "./requests";

export async function fetchPage(url: string): Promise<FetchedPage> {
  const page = await ask("fetchUrl", url);
  return { ...page, data: fromBase64(page.data) };
}

// The bundle puts this file where lib/fetch-page.ts was (scripts/build-addon.mjs SWAPS).
void ({ fetchPage } satisfies typeof import("../../../lib/fetch-page"));
