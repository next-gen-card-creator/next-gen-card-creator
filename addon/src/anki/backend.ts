// app/backend.ts for the add-on: the same calls, done inside Anki. Card writing, Define and
// reading PDFs run right here in the page (the same lib/ code the web server runs); files,
// the collection and the keys go through Python.

import type { AddedToAnki, AppConfig, backend as webBackend, Exported, Usage } from "../../../app/backend";
import { aiError } from "../../../lib/ai-errors";
import type { ClaudeDesktop } from "../../../lib/claude";
import { withApiKey } from "../../../lib/generate";
import {
  createJob,
  deleteJob,
  getJob,
  loadDraft,
  pictureKey,
  saveDraft,
  type Job,
  type SavedDraft,
  type UploadMode,
} from "../../../lib/jobs";
import type { AiChoice } from "../../../lib/models";
import { draftToNotes } from "../../../lib/notes";
import { AFMT, CSS, FIELDS, NOTETYPE_ID, NOTETYPE_NAME, QFMT } from "../../../lib/notetype";
import { styleExamplesBlock, type DraftCard } from "../../../lib/rules";
import {
  addPicture,
  addReadingUpload,
  defineForJob,
  flagDuplicates,
  generateForJob,
  questionSetReadings,
  type DefineRequest,
  type GenerateRequest,
  type GenerateResult,
  type OnProgress,
  type ReadingStatus,
} from "../../../lib/service";
import { addonBase } from "./bridge";
import { ask } from "./requests";
import { getText, putFile } from "../../../lib/store";
import { collection, loadCollection } from "./collection";

const bytes = async (file: Blob) => new Uint8Array(await file.arrayBuffer());

/** The collection is read once when the window opens (it can be large); config() and decks() share that read. */
let collectionRead: Promise<void> | null = null;
const collectionReady = () => (collectionRead ??= loadCollection());

/** `key` is the one the window shows (storedKey): the user's Google AI Studio key. */
async function withKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await withApiKey(key, fn);
  } catch (e) {
    throw new Error(aiError(e).error);
  }
}

const cardCount = (n: number) => `${n} card${n === 1 ? "" : "s"}`;

function addedMessage(deck: string, { added, updated, unchanged }: { added: number; updated: number; unchanged: number }) {
  const parts: string[] = [];
  if (added) parts.push(`Added ${cardCount(added)} to ${deck}.`);
  if (updated) parts.push(`Updated ${cardCount(updated)} already in Anki.`);
  if (unchanged) parts.push(`${cardCount(unchanged)} already in Anki ${unchanged === 1 ? "was" : "were"} unchanged.`);
  return parts.join(" ");
}

/** Must offer everything the web version does: the page is bundled with this one in its place. */
export const backend: typeof webBackend = {
  async config(): Promise<AppConfig> {
    await collectionReady();
    return {
      online: false,
      directUpload: false,
      // The key is the user's own, kept in the add-on's config and shown in the window (storedKey).
      serverKey: false,
      hasCollection: true,
      inAnki: true,
      defaultDeck: collection.currentDeck() || "Next-gen Card Creator",
    };
  },

  async decks(): Promise<string[]> {
    await collectionReady();
    return collection.decks();
  },

  /** The add-on's config holds the key, so it lasts across Anki restarts (Tools → Add-ons → Config shows it too). */
  storedKey: () => ask("getKey"),
  saveKey: async (key: string) => void (await ask("setKey", { key })),
  storedChoice: () => ask("getChoice"),
  saveChoice: async (choice: AiChoice) => void (await ask("setChoice", choice)),

  async createJob(files: File[], mode?: UploadMode): Promise<Job> {
    return createJob(await Promise.all(files.map(async (f) => ({ name: f.name, data: await bytes(f) }))), mode);
  },

  async openJob(id: string): Promise<{ job: Job; draft: SavedDraft | null } | null> {
    try {
      return { job: await getJob(id), draft: await loadDraft(id) };
    } catch {
      return null;
    }
  },

  saveDraft,
  deleteJob,

  /** Claude Desktop, when it's installed: cards and Questions for Claude go through it (lib/claude.ts). */
  async claude(): Promise<ClaudeDesktop | null> {
    if (!(await ask("claudeInstalled").catch(() => false))) return null;
    return {
      files: { read: getText, write: putFile },
      open: (link) => ask("openClaude", link),
      async styleExamples() {
        await collectionReady();
        return styleExamplesBlock(collection.styleExamples());
      },
      async checkCards(cards) {
        await collectionReady();
        return flagDuplicates(cards);
      },
      questionSetReadings: (jobId) => questionSetReadings(jobId),
    };
  },

  /** Hands the extension to Claude Desktop, which shows its Install box. */
  installClaudeExtension: () => ask("installClaudeExtension"),
  showClaudeExtension: async () => void (await ask("showClaudeExtension")),
  /** Whether the extension has run in Claude Desktop (setup step 2). */
  claudeConnected: () => ask("claudeConnected").catch(() => false),

  generate: (id: string, req: GenerateRequest, key: string, onProgress?: OnProgress): Promise<GenerateResult> =>
    withKey(key, () => generateForJob(id, req, onProgress)),

  define: (id: string, req: DefineRequest, key: string): Promise<{ definition: string; usage: Usage }> =>
    withKey(key, () => defineForJob(id, req)),

  async uploadReading(id: string, url: string, file: File): Promise<ReadingStatus> {
    return addReadingUpload(id, url, file.name, await bytes(file));
  },

  async addPicture(id: string, picture: Blob): Promise<string> {
    return addPicture(id, await bytes(picture), picture.type);
  },

  /** Adds the cards straight to the open collection; cards added before (same guid) are updated instead. */
  async exportCards(job: Job, deck: string, tags: string[], cards: DraftCard[]): Promise<Exported> {
    const notes = await draftToNotes(job, tags, cards, (img) => ask("addMedia", pictureKey(job.id, img)));
    const deckName = deck.trim() || "Next-gen Card Creator";
    const done = await ask("addNotes", {
      deck: deckName,
      notetype: { id: NOTETYPE_ID, name: NOTETYPE_NAME, fields: FIELDS, qfmt: QFMT, afmt: AFMT, css: CSS },
      notes,
    });
    // The duplicate check and deck list should see the new cards.
    collectionRead = loadCollection();
    const { step, noteIds, updated } = done;
    return { message: addedMessage(deckName, done), added: { deck: deckName, step, noteIds, updated } };
  },

  async undoAdd({ deck, step, noteIds, updated }: AddedToAnki): Promise<string> {
    const { removed, restored } = await ask("undoAdd", { step, noteIds, updated });
    collectionRead = loadCollection();
    if (!removed && !restored) return "Those cards are no longer in Anki.";
    const parts = removed ? [`Took ${cardCount(removed)} back out of ${deck}.`] : [];
    if (restored) parts.push(`${cardCount(restored)} already in Anki ${restored === 1 ? "has its" : "have their"} earlier text back.`);
    else if (updated)
      parts.push(`${cardCount(updated)} already in Anki keep${updated === 1 ? "s" : ""} the new text (Anki has done something else since).`);
    return parts.join(" ");
  },

  slideUrl: (id: string, slide: number) => `${addonBase()}user_files/jobs/${id}/slide-${slide}.png`,
  imageUrl: (id: string, file: string) => `${addonBase()}user_files/jobs/${id}/${file}`,
};
