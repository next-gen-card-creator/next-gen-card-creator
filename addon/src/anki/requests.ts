// Every request the page makes of the add-on's Python, with what it sends and what comes back.
// Python answers them in addon/__init__.py (HANDLERS, BACKGROUND and OPS); requests.test.ts
// checks the two lists have the same names.

import type { ExportNote } from "../../../lib/apkg";
import type { FetchedPage } from "../../../lib/fetch-page";
import type { AiChoice } from "../../../lib/models";
import type { ExistingNote } from "../../../lib/style";
import { py } from "./bridge";

/** What the collection read gives (addon/cards.py read_collection). */
export type CollectionRead = { decks: string[]; currentDeck: string; clozeNotes: ExistingNote[] };

/** The reviewed cards for Add to Anki (addon/cards.py add_notes). */
export type AddNotes = {
  deck: string;
  notetype: { id: number; name: string; fields: string[]; qfmt: string; afmt: string; css: string };
  notes: ExportNote[];
};

export type Added = { added: number; updated: number; unchanged: number; step: number; noteIds: number[] };

/** What Undo add to Anki did (addon/cards.py undo_add): notes taken out, and updated ones given their old text back. */
export type Undone = { removed: number; restored: number };

/** [what the page sends, what Python answers]; null: nothing sent. */
type Requests = {
  /** A lecture's file; `data` is base64. */
  putFile: [{ key: string; data: string }, null];
  /** A lecture's file as base64, or null if there's none. */
  getFile: [string, string | null];
  deleteFile: [string, null];
  deleteFolder: [string, null];
  collection: [null, CollectionRead];
  /** Copies a stored picture into Anki's media folder; answers the name it has there. */
  addMedia: [string, string];
  addNotes: [AddNotes, Added];
  undoAdd: [Pick<Added, "step" | "noteIds" | "updated">, Undone];
  /** The Google AI Studio (Gemini) key, or "". */
  getKey: [null, string];
  /** Saves the Gemini key ("" removes it). */
  setKey: [{ key: string }, null];
  /** The AI chosen last time, or null before the first choice. */
  getChoice: [null, AiChoice | null];
  setChoice: [AiChoice, null];
  /** A reading's page or PDF, fetched by Python (a page in Anki's window can't read other sites); `data` is base64. */
  fetchUrl: [string, Omit<FetchedPage, "data"> & { data: string }];
  openLink: [string, null];
  claudeInstalled: [null, boolean];
  /** Opens a claude:// link; false if Claude Desktop couldn't be opened. */
  openClaude: [string, boolean];
  /** Hands the extension file to Claude Desktop, which shows its Install box ("shown": its folder was opened instead). */
  installClaudeExtension: [null, "opened" | "shown" | "missing"];
  showClaudeExtension: [null, null];
  /** Whether the extension has run in Claude Desktop (it leaves claude-connected.json in user_files). */
  claudeConnected: [null, boolean];
};

export type RequestName = keyof Requests;

/** The same names, for the check against Python's. */
export const REQUEST_NAMES = Object.keys({
  putFile: 1,
  getFile: 1,
  deleteFile: 1,
  deleteFolder: 1,
  collection: 1,
  addMedia: 1,
  addNotes: 1,
  undoAdd: 1,
  getKey: 1,
  setKey: 1,
  getChoice: 1,
  setChoice: 1,
  fetchUrl: 1,
  openLink: 1,
  claudeInstalled: 1,
  openClaude: 1,
  installClaudeExtension: 1,
  showClaudeExtension: 1,
  claudeConnected: 1,
} satisfies Record<RequestName, 1>) as RequestName[];

/** Asks the add-on's Python; rejects with its error if the handler failed. */
export function ask<N extends RequestName>(
  name: N,
  ...arg: Requests[N][0] extends null ? [] : [Requests[N][0]]
): Promise<Requests[N][1]> {
  return py<Requests[N][1]>(name, arg[0] ?? null);
}
