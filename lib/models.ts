// Which Gemini models to try, in order: when one is busy or out of today's allowance the next is
// tried. Cards are written with the user's own Google AI Studio key (pasted in the window, or
// GEMINI_API_KEY on your own computer). On a server, GEMINI_MODEL / GEMINI_DEFINE_MODEL override
// these (lib/config.ts). The other way to make cards is Claude Desktop (lib/claude.ts), with no key.

export const GEMINI_CARD_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3-flash-preview",
  "gemini-2.5-flash",
];

/** Small and fast models for term definitions (about 1.5 s, against 5 s or more for the card models). */
export const GEMINI_DEFINE_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];

/** The define models, then the card models in case those are busy or used up. */
export const withFallback = (define: string[], cards: string[]) => [...new Set([...define, ...cards])];

/** Which AI writes a lecture's cards: Gemini through the user's Google AI Studio key, or Claude Desktop on their Claude plan. */
export type AiChoice = "gemini" | "claude";
