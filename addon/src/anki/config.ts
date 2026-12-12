// lib/config.ts for the add-on: no environment variables, just the default model lists.

import { GEMINI_CARD_MODELS, GEMINI_DEFINE_MODELS, withFallback } from "../../../lib/models";

export const config = {
  models: () => GEMINI_CARD_MODELS,
  defineModels: () => withFallback(GEMINI_DEFINE_MODELS, GEMINI_CARD_MODELS),
};

// The bundle puts this file where lib/config.ts was (scripts/build-addon.mjs SWAPS). Its folders
// (jobsDir, collectionPath) are read only by modules the bundle swaps out too.
void ({ config } satisfies { config: Pick<(typeof import("../../../lib/config"))["config"], "models" | "defineModels"> });
