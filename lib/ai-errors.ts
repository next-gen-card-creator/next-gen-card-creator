// Turns a failed AI request into an error message the page can show as is.

import { ApiError } from "@google/genai";
import { DailyQuotaError, MissingKeyError } from "./generate";

const KEYS_PAGE = "aistudio.google.com/apikey";

const NO_KEY = process.env.VERCEL || process.env.NGCC_ADDON
  ? 'Your Google AI Studio key is missing. Choose Google AI Studio under "Which AI writes the cards?" and paste your key in.'
  : 'No Google AI Studio key. Put GEMINI_API_KEY=... in the .env.local file in the app\'s folder, then restart the app, or choose Google AI Studio under "Which AI writes the cards?" and paste one in.';

export function aiError(e: unknown): { error: string; status: number } {
  if (e instanceof MissingKeyError) return { error: NO_KEY, status: 500 };
  if (e instanceof DailyQuotaError) return { error: e.message, status: 429 };
  if (e instanceof ApiError) {
    if (e.status === 429) return { error: "Gemini rate limit reached. Wait a minute and try again.", status: 429 };
    if (e.status === 401 || e.status === 403 || /API key/i.test(e.message))
      return { error: `Google didn't accept your key. Check it under Google AI Studio, or make a new one at ${KEYS_PAGE}.`, status: 500 };
    return { error: `Gemini error ${e.status}: ${e.message}`, status: 500 };
  }
  return { error: (e as Error).message, status: 500 };
}

export function aiErrorResponse(e: unknown): Response {
  const { error, status } = aiError(e);
  return Response.json({ error }, { status });
}
