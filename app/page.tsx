// Next-gen Card Creator. Copyright (C) 2026 the Next-gen Card Creator developers.
// Licensed under the GNU Affero General Public License v3 or later, with the additional terms in NOTICE.
"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  addCloze,
  blanks,
  clozeNumbers,
  rawRange,
  removeCloze,
  setBlankNumber,
  type TextEdit,
} from "@/lib/cloze";
import { flagRepeats } from "@/lib/dedupe";
import {
  handAdded,
  knownDefinition,
  ownSlide,
  selectedTerm,
  type CardImage,
  type Definition,
} from "@/lib/extras";
import {
  askQuestions,
  followAnswers,
  followRun,
  runMessage,
  runStatus,
  savedQuestions,
  saveQuestions,
  startRun,
  type AskKind,
  type ClaudeDesktop,
  type ClaudeQuestion,
  type ClaudeStatus,
  type QuestionSetReading,
} from "@/lib/claude";
import { draftReducer, emptyDraft, tickedAtStart, type Card, type DraftState } from "@/lib/draft";
import type { Job, SavedDraft, UploadMode } from "@/lib/jobs";
import { DEFAULT_SETTINGS, lectureCards, splitSlides, writeLecture } from "@/lib/lecture-run";
import { cropSlide, pictureFromFile } from "@/lib/picture";
import {
  LECTURE_TYPES,
  LECTURE_TYPE_LABELS,
  applyTarget,
  cardTarget,
  type LectureType,
} from "@/lib/rules";
import type { AiChoice } from "@/lib/models";
import type { OnProgress, Progress, ReadingStatus } from "@/lib/service";
import { backend, type AddedToAnki, type AppConfig } from "./backend";

/**
 * One request on the "Writing cards" screen: its slides (none for a CSBL), when it was sent, and
 * how far it is. `work` is the share of it the AI has shown it has done, which only goes up.
 */
type BatchState = { slides: number[]; started?: number; progress?: Progress; work?: number; cards?: number; done?: boolean };
type Writing = { started: number; batches: BatchState[] };

/** The "Writing cards" screen at its start: one batch per list of slides ([[]] for a question set). */
const startWriting = (batches: number[][]): Writing => ({ started: Date.now(), batches: batches.map((slides) => ({ slides })) });
/** A batch's request has just been sent. */
const sentNow = (): Partial<BatchState> => ({ started: Date.now() });

type Stage = "upload" | "setup" | "generating" | "claude" | "review";
/** Cards being made in Claude Desktop (lib/claude.ts): which request, whether Claude opened, and the latest status. */
type ClaudeRun = { requestId: string; opened: boolean; started: number; status: ClaudeStatus | null };

/** How the app writes cards (lib/lecture-run.ts); the speed tests try other settings. */
const SETTINGS = DEFAULT_SETTINGS;
/** New lectures' deck, unless Anki's selected deck is known (the add-on); each lecture keeps the one chosen for it. */
const DEFAULT_DECK = "Next-gen Card Creator";
/** The public source code, which the AGPL says users of the app (and the website) must be offered. */
const SOURCE_URL = "https://github.com/next-gen-card-creator/next-gen-card-creator";

/** Cloze text → preview HTML with the blanks highlighted. */
function preview(text: string): string {
  let k = 0;
  return text.replace(
    /\{\{c(\d+)::(.*?)(?:::(.*?))?\}\}/g,
    (_m, n, answer, hint) =>
      `<span class="blank" data-blank="${k++}" title="c${n}${hint ? ` · hint: ${hint}` : ""}"><sup>${n}</sup>${answer}</span>`,
  );
}

export default function Home() {
  const [stage, setStage] = useState<Stage>("upload");
  const [job, setJob] = useState<Job | null>(null);
  const [type, setType] = useState<LectureType>("medical-science");
  const [deck, setDeck] = useState(DEFAULT_DECK);
  const [tags, setTags] = useState("");
  const [decks, setDecks] = useState<string[]>([]);
  const [summary, setSummary] = useState<string[]>([]);
  const [readings, setReadings] = useState<ReadingStatus[]>([]);
  const [writing, setWriting] = useState<Writing | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  /** The result of Add to Anki / Export, popped up at the bottom of the window wherever the page is scrolled. */
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);
  const [exporting, setExporting] = useState(false);
  /** Add to Anki says "Added ✓" for a moment after it has worked. */
  const [justAdded, setJustAdded] = useState(false);
  /** The last Add to Anki, until it is taken back; `draft` is the cards' state when it was done. */
  const [lastAdd, setLastAdd] = useState<{ added: AddedToAnki; draft: DraftState } | null>(null);
  const [undoingAdd, setUndoingAdd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showEmpty, setShowEmpty] = useState(false);
  const [bigSlide, setBigSlide] = useState<number | null>(null);
  const [failedSlides, setFailedSlides] = useState<number[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [uploadingUrl, setUploadingUrl] = useState("");
  const [config, setConfig] = useState<AppConfig>({ online: false, directUpload: false, serverKey: false, hasCollection: true });
  const [apiKey, setApiKey] = useState("");
  const [keyOpen, setKeyOpen] = useState(false);
  /** Which AI writes the cards, picked on the setup screen before every lecture; starts on the last one picked. */
  const [ai, setAi] = useState<AiChoice | null>(null);
  /** The card whose "+ Image" picker is open, and the slide it opens on. */
  const [picker, setPicker] = useState<{ cardId: string; slide: number } | null>(null);
  /** Claude Desktop, when it's installed (the add-on only): cards can be made there instead of through the key. */
  const [claudeDesktop, setClaudeDesktop] = useState<ClaudeDesktop | null>(null);
  /** Whether the Card Creator extension has run in Claude Desktop (setup step 2 done). */
  const [claudeConnected, setClaudeConnected] = useState(false);
  const [claude, setClaude] = useState<ClaudeRun | null>(null);
  /** These cards came from Claude Desktop, so Define and Explain go to Claude too. */
  const [byClaude, setByClaude] = useState(false);
  /** Define / Explain questions waiting for Claude (lib/claude.ts), and whether Claude was opened for them. */
  const [asks, setAsks] = useState<ClaudeQuestion[]>([]);
  const asksRef = useRef<ClaudeQuestion[]>([]);
  const [asksSent, setAsksSent] = useState(false);
  /** The cards already have their slides by default (fresh cards, or a draft the server has brought up to date). */
  const [slidesOnBack, setSlidesOnBack] = useState(false);

  // Every change to the cards is a Draft event (lib/draft.ts), which keeps the undo history.
  const [draftState, dispatch] = useReducer(draftReducer, emptyDraft);
  const cards = draftState.cards;
  const undoCount = draftState.undo.length;

  /** Replaces all cards (a fresh run or a reopened draft) and forgets the undo history. */
  const loadCards = (list: Card[]) => dispatch({ type: "load", cards: list });

  const undo = useCallback(() => dispatch({ type: "undo" }), []);

  /** Takes the last Add to Anki back out of Anki (addon/cards.py undo_add). The cards stay here to add again. */
  const undoAdd = useCallback(async () => {
    if (!lastAdd) return;
    setUndoingAdd(true);
    try {
      const message = await backend.undoAdd(lastAdd.added);
      setLastAdd(null);
      setJustAdded(false);
      setNotice(message);
      setToast({ text: message });
      backend.decks().then(setDecks);
    } catch (e) {
      setToast({ text: `Couldn't undo adding the cards: ${(e as Error).message}`, bad: true });
    }
    setUndoingAdd(false);
  }, [lastAdd]);

  /** Undo takes back the add when nothing in the cards has changed since; otherwise the last change. */
  const addIsLatest = !!lastAdd && lastAdd.draft === draftState;

  // Ctrl+Z. A box's own undo is unreliable once React controls it, so take over everywhere
  // except the one-line boxes (deck, tags, why), which keep the browser's.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "z") return;
      const t = e.target;
      if (t instanceof HTMLInputElement && t.type !== "checkbox") return;
      if (!undoCount && !addIsLatest) return;
      e.preventDefault();
      if (addIsLatest) {
        if (!undoingAdd) void undoAdd();
      } else undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, undoCount, addIsLatest, undoAdd, undoingAdd]);

  useEffect(() => {
    backend.config().then(async (c) => {
      setApiKey(await backend.storedKey());
      setAi(await backend.storedChoice().catch(() => null));
      setConfig(c);
      if (c.defaultDeck) setDeck(c.defaultDeck);
    });
    backend.decks().then(setDecks);
    const claudeFound = backend.claude();
    void claudeFound.then(async (found) => {
      setClaudeDesktop(found);
      if (found) setClaudeConnected(await backend.claudeConnected());
    });
    // Reopen the job named in the URL, with its saved draft.
    const id = new URLSearchParams(location.search).get("job");
    if (!id) return;
    backend.openJob(id).then((opened) => {
      if (!opened) return;
      const { job, draft } = opened;
      setJob(job);
      setType(draft?.type ?? job.guessedType);
      if (draft) {
        setDeck(draft.deck);
        setTags(draft.tags);
        setReadings(draft.readings ?? []);
        setSummary(draft.summary ?? []);
        setSlidesOnBack(!!draft.slidesOnBack);
        setByClaude(!!draft.byClaude);
        // Drafts saved before byClaude existed: Claude's finished status says where the cards came from.
        void claudeFound.then(async (claude) => {
          if (!claude) return;
          if (!draft.byClaude && (await runStatus(claude.files, job.id))?.state === "done") setByClaude(true);
          const list = await savedQuestions(claude.files, job.id);
          asksRef.current = list;
          setAsks(list);
        });
        loadCards(draft.cards);
        setStage("review");
        return;
      }
      setStage("setup");
      // Claude may still be writing (or have finished) while this window was closed.
      void claudeFound.then(async (claude) => {
        const status = claude && (await runStatus(claude.files, job.id));
        if (status?.state !== "working" && status?.state !== "done") return;
        setClaude({ requestId: status.requestId, opened: true, started: Date.now(), status: null });
        setStage("claude");
      });
    });
  }, []);

  // While Claude Desktop writes the cards: follow its status file, and take the cards when it's done.
  const claudeRequest = claude?.requestId;
  useEffect(() => {
    if (stage !== "claude" || !job || !claudeRequest || !claudeDesktop) return;
    return followRun(claudeDesktop, job.id, claudeRequest, {
      progress: (status) => setClaude((c) => c && { ...c, status }),
      done: (cards, status) => {
        setSummary(status.keyPoints ?? []);
        setSlidesOnBack(true);
        setByClaude(true);
        setFailedSlides([]);
        loadCards(tickedAtStart(cards));
        setStage("review");
      },
      failed: (error) => {
        setError(`Claude couldn't make the cards: ${error}.`);
        setStage("setup");
      },
    });
  }, [stage, job, claudeRequest, claudeDesktop]);

  // Autosave the draft while reviewing.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (stage !== "review" || !job) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      const draft: SavedDraft = { type, deck, tags, cards, readings, summary, slidesOnBack, byClaude };
      backend.saveDraft(job.id, draft);
    }, 600);
  }, [stage, job, type, deck, tags, cards, readings, summary, slidesOnBack, byClaude]);

  /** Every change to the waiting questions is saved with the lecture, for the extension to read. */
  const changeAsks = useCallback(
    (fn: (prev: ClaudeQuestion[]) => ClaudeQuestion[]) => {
      if (!job || !claudeDesktop) return;
      const next = fn(asksRef.current);
      asksRef.current = next;
      setAsks(next);
      if (!next.length) setAsksSent(false);
      void saveQuestions(claudeDesktop.files, job.id, next);
    },
    [job, claudeDesktop],
  );

  // While questions wait for Claude: watch for its answers and put each on its card, definitions on
  // the back and explanations on the Extra line, as one undo step.
  const waitingForClaude = stage === "review" && asks.length > 0;
  useEffect(() => {
    if (!waitingForClaude || !job || !claudeDesktop) return;
    return followAnswers(claudeDesktop.files, job.id, () => asksRef.current, (got) => {
      dispatch({ type: "answers", got });
      const answered = new Set(got.map(({ answer }) => answer.id));
      changeAsks((prev) => prev.filter((a) => !answered.has(a.id)));
    });
  }, [waitingForClaude, job, claudeDesktop, changeAsks]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.bad ? 12000 : 6000);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!justAdded) return;
    const timer = setTimeout(() => setJustAdded(false), 3000);
    return () => clearTimeout(timer);
  }, [justAdded]);

  // Closing now would lose work that lives only in this page (cards being written). The add-on
  // asks before its window closes (addon/__init__.py reads this flag); a browser tab asks its own way.
  const working = stage === "generating" || busy || exporting;
  useEffect(() => {
    (window as unknown as { __ngccWorking?: boolean }).__ngccWorking = working;
    if (!working || config.inAnki) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [working, config.inAnki]);

  function keyMissing(): boolean {
    if (apiKey || config.serverKey) return false;
    showKey();
    setError("Add your Google AI Studio key first.");
    return true;
  }

  /** The AI picked for this lecture, remembered for the next one. */
  function chooseAi(choice: AiChoice) {
    setAi(choice);
    setError("");
    void backend.saveChoice(choice);
    // Installed since the window opened?
    if (choice === "claude" && !claudeDesktop) void recheckClaude();
  }

  /** Looks again for Claude Desktop and the extension (the setup steps check every few seconds). */
  const recheckClaude = useCallback(async () => {
    const found = await backend.claude();
    // The same object while it stays installed, so what follows a Claude run doesn't restart.
    setClaudeDesktop((had) => (had && found ? had : found));
    const connected = !!found && (await backend.claudeConnected());
    setClaudeConnected(connected);
    if (connected) setError("");
    return found;
  }, []);

  /** The files of this upload, so the setup screen can read them again the other way. */
  const [uploaded, setUploaded] = useState<File[]>([]);

  async function upload(files: FileList | File[] | null, mode?: UploadMode) {
    if (!files?.length) return;
    const list = Array.from(files);
    setError("");
    setBusy(true);
    let j: Job;
    try {
      j = await backend.createJob(list, mode);
    } catch (e) {
      setBusy(false);
      return setError((e as Error).message);
    }
    setBusy(false);
    setUploaded(list);
    // Read the other way: the first reading of these files is no longer needed.
    if (mode && job) void backend.deleteJob(job.id);
    setJob(j);
    setType(j.guessedType);
    setTags(j.name.replace(/\s+/g, "_"));
    history.replaceState(null, "", `?job=${j.id}`);
    setStage("setup");
  }

  async function callGenerate(slides?: number[], onProgress?: OnProgress) {
    const data = await backend.generate(job!.id, { type, slides, settings: SETTINGS }, apiKey, onProgress);
    return data;
  }

  /** Updates one batch on the "Writing cards" screen. */
  const updateBatch = (i: number, change: Partial<BatchState> | ((b: BatchState) => Partial<BatchState>)) =>
    setWriting(
      (w) =>
        w && {
          ...w,
          batches: w.batches.map((b, j) => (j === i ? { ...b, ...(typeof change === "function" ? change(b) : change) } : b)),
        },
    );
  const batchProgress = (i: number) => (p: Progress) =>
    updateBatch(i, (b) => ({
      progress: p,
      work: Math.max(b.work ?? 0, workDone(b, p)),
      ...(p.stage === "writing" && { cards: p.cards }),
    }));

  /** Cards over the target ("maybe"), probable repeats and image cards whose picture shows the answer start unticked. */
  async function generateAll() {
    if (!job || keyMissing()) return;
    setError("");
    setStage("generating");
    setSlidesOnBack(true);
    try {
      if (job.mode === "csbl") {
        setWriting(startWriting([[]]));
        updateBatch(0, sentNow());
        const data = await callGenerate(undefined, batchProgress(0));
        setSummary(data.keyPoints ?? []);
        setReadings((data.readings ?? []).map((r) => ({ ...r, carded: r.ok })));
        loadCards(tickedAtStart(applyTarget(flagRepeats(data.cards), cardTarget("csbl", data.knowledgeQuestions ?? 1))));
      } else {
        const batches = splitSlides(
          job.slides.map((s) => s.index),
          SETTINGS.slidesPerRequest,
        );
        setWriting(startWriting(batches));
        const run = await writeLecture(batches, callGenerate, SETTINGS.atOnce, {
          onStart: (i) => updateBatch(i, sentNow()),
          onProgress: (i, p) => batchProgress(i)(p),
          onDone: (i, result) => updateBatch(i, { done: true, cards: result?.cards.length ?? 0 }),
        });
        if (run.failed.length === job.slides.length) throw new Error(run.lastError);
        setSummary(run.results.flatMap((r) => r?.keyPoints ?? []));
        loadCards(tickedAtStart(lectureCards(run, type, job.slides)));
        setFailedSlides(run.failed);
        if (run.failed.length)
          setError(`${run.failed.length} slides couldn't be done (${run.lastError}). Use "Retry failed slides" above.`);
      }
      setStage("review");
    } catch (e) {
      setError((e as Error).message);
      setStage("setup");
    }
  }

  /** Opens Claude Desktop with the message ready; the cards come back through claude.json. */
  async function makeWithClaude() {
    if (!job) return;
    const claudeFound = claudeDesktop && claudeConnected ? claudeDesktop : await recheckClaude();
    if (!claudeFound) return setError("Claude Desktop isn't installed yet: see step 1 under Claude Desktop.");
    if (!(claudeConnected || (await backend.claudeConnected())))
      return setError("Add Card Creator to Claude first: step 2 under Claude Desktop.");
    setError("");
    try {
      // A question set: its readings are opened here, as for Gemini, and handed to Claude with it.
      let readings: QuestionSetReading[] | undefined;
      if (job.mode === "csbl") {
        setNotice("Opening the reading material…");
        const found = await claudeFound.questionSetReadings(job.id);
        setReadings(
          found.map(({ url, title, ok, problem, truncated, uploaded, file }) => ({ url, title, ok, problem, truncated, uploaded, file, carded: ok })),
        );
        readings = found.filter((r) => r.ok).map(({ title, url, text, truncated }) => ({ title, url, text, truncated }));
        setNotice("");
      }
      const { requestId, opened } = await startRun(claudeFound, job, type, readings);
      // The run drops waiting questions: their cards are being replaced.
      asksRef.current = [];
      setAsks([]);
      setAsksSent(false);
      setClaude({ requestId, opened, started: Date.now(), status: null });
      setStage("claude");
    } catch (e) {
      setNotice("");
      setError((e as Error).message);
    }
  }

  /** Re-asks for the given slides and swaps their cards in, keeping slide order. */
  async function regenerateSlides(slides: number[]): Promise<boolean> {
    const data = await callGenerate(slides);
    dispatch({ type: "regenerated", slides, cards: data.cards, slideCount: job!.slides.length });
    return true;
  }

  /** Sends a Word/PDF copy of a reading that wouldn't open; it's used from now on. */
  async function uploadReading(url: string, file: File | undefined) {
    if (!file || !job) return;
    setError("");
    setUploadingUrl(url);
    try {
      const reading = await backend.uploadReading(job.id, url, file);
      setReadings((prev) => prev.map((r) => (r.url === url ? reading : r)));
    } catch (e) {
      setError(`Couldn't use that file: ${(e as Error).message}`);
    }
    setUploadingUrl("");
  }

  /** Makes extra cards from the uploaded readings only, adding them without touching the rest. */
  async function addFromUploads() {
    const urls = readings.filter((r) => r.uploaded && r.ok && !r.carded).map((r) => r.url);
    if (!urls.length || keyMissing()) return;
    setBusy(true);
    setError("");
    try {
      const data = await backend.generate(job!.id, { type, supplement: urls }, apiKey);
      dispatch({ type: "more", cards: data.cards });
      setReadings((prev) => prev.map((r) => (urls.includes(r.url) ? { ...r, carded: true } : r)));
      if (!data.cards.length) setError("The uploaded readings didn't answer any of the case's knowledge questions.");
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  }

  async function regenerateSlide(slide: number) {
    const lost = handAdded(cards.filter((c) => c.slide === slide));
    const what = [plural(lost.images, "image"), plural(lost.definitions, "definition")].filter(Boolean).join(" and ");
    if (what && !confirm(`Regenerating replaces this slide's cards, so the ${what} you added will go. Continue? (Undo brings them back.)`))
      return;
    setBusy(true);
    setError("");
    try {
      await regenerateSlides([slide]);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  }

  async function retryFailed() {
    setBusy(true);
    setError("");
    let still = [...failedSlides];
    for (const chunk of splitSlides(failedSlides, SETTINGS.slidesPerRequest)) {
      try {
        await regenerateSlides(chunk);
        still = still.filter((s) => !chunk.includes(s));
      } catch (e) {
        setError(`Still couldn't do ${still.length} slides: ${(e as Error).message}`);
      }
    }
    setFailedSlides(still);
    setBusy(false);
  }

  async function deleteMyFiles() {
    if (!job || !confirm("Delete this lecture's slides and cards from the server? You can't get them back.")) return;
    await backend.deleteJob(job.id);
    // A full page load on purpose: it resets every piece of state.
    location.search = "";
  }

  const update = useCallback(
    (id: string, patch: Partial<Card>, key?: string) => dispatch({ type: "edit", id, patch, key, at: Date.now() }),
    [],
  );

  const remove = useCallback((id: string) => dispatch({ type: "remove", id }), []);

  const toggleSelect = useCallback(
    (id: string) =>
      setSelected((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );

  /** Merges the cards ticked "combine" into one, renumbering blanks so none overlap. */
  function combineSelected() {
    if (cards.filter((c) => selected.has(c.id)).length < 2) return;
    dispatch({ type: "combine", ids: [...selected] });
    setSelected(new Set());
  }

  const addCard = (slide?: number, question?: string) => dispatch({ type: "add", id: crypto.randomUUID(), slide, question });

  /**
   * Define or Explain the words highlighted on a card. A term defined on any card of this lecture is
   * reused. Cards from Claude Desktop (or no key at all) leave the question for Claude and get null:
   * the answer arrives later. Otherwise the AI is asked through the key (one request).
   */
  async function askAbout(card: Card, kind: AskKind, term: string): Promise<string | null> {
    if (kind === "define") {
      const known = knownDefinition(cards, term);
      if (known) return known;
    }
    if (claudeDesktop && (byClaude || (!apiKey && !config.serverKey))) {
      const ask: ClaudeQuestion = {
        id: crypto.randomUUID(),
        kind,
        cardId: card.id,
        term,
        card: card.text,
        extra: card.why,
        slide: card.slide,
        question: card.question,
      };
      changeAsks((prev) => [...prev, ask]);
      // The first question of a batch opens Claude with it ready; more asked before Claude answers join it.
      if (!asksSent) void sendAsksToClaude();
      return null;
    }
    if (keyMissing()) throw new Error("no API key yet");
    const data = await backend.define(job!.id, { term, card: card.text, slide: card.slide, question: card.question, kind }, apiKey);
    return data.definition;
  }

  const cancelAsk = (id: string) => changeAsks((prev) => prev.filter((a) => a.id !== id));

  /** Opens Claude Desktop on "answer my questions"; the answers come back through claude-answers.json. */
  async function sendAsksToClaude() {
    if (!job || !claudeDesktop) return;
    setError("");
    if (await askQuestions(claudeDesktop, job)) setAsksSent(true);
    else setError("Claude Desktop didn't open. It needs to be installed, with the Next-gen Card Creator extension added.");
  }

  // These run after an await, so they build on the latest cards rather than the card as it was.
  const addDefinition = (cardId: string, definition: Definition) => dispatch({ type: "define", id: cardId, definition });
  const addExplanation = (cardId: string, text: string) => dispatch({ type: "explain", id: cardId, text });

  const addImage = (cardId: string, img: CardImage) =>
    dispatch({ type: "image", id: cardId, image: img });

  /** Uploads a picture that is already cropped and scaled, and adds it to the back of the card. */
  async function addPicture(cardId: string, picture: Blob) {
    const file = await backend.addPicture(job!.id, picture);
    addImage(cardId, { id: crypto.randomUUID(), file, front: false });
  }

  async function exportApkg() {
    if (!job) return;
    const chosen = cards.filter((c) => c.include);
    const bad = chosen.find((c) => !/\{\{c\d+::/.test(c.text));
    if (bad) {
      const message = `A ticked card has no blanks: "${bad.text.slice(0, 60)}…"`;
      setError(message);
      return setToast({ text: message, bad: true });
    }
    setExporting(true);
    setError("");
    try {
      const { message, added } = await backend.exportCards(job, deck, ["CardMaker", ...tags.split(/[\s,]+/).filter(Boolean)], chosen);
      setLastAdd(added ? { added, draft: draftState } : null);
      setNotice(message);
      setToast({ text: message });
      setJustAdded(true);
      // A new deck name is now one of the collection's decks.
      if (config.inAnki) backend.decks().then(setDecks);
    } catch (e) {
      setError((e as Error).message);
      setToast({ text: `Couldn't ${config.inAnki ? "add the cards" : "export"}: ${(e as Error).message}`, bad: true });
    }
    setExporting(false);
  }

  // Group cards under their slide (lectures) or discussion question (CSBL).
  const groups = useMemo(() => {
    if (!job) return [];
    if (job.mode === "csbl") {
      const order: string[] = [];
      const by = new Map<string, Card[]>();
      for (const c of cards) {
        const q = c.question ?? "";
        if (!by.has(q)) {
          by.set(q, []);
          order.push(q);
        }
        by.get(q)!.push(c);
      }
      return order.map((q) => ({ key: q, slide: undefined as number | undefined, question: q as string | undefined, cards: by.get(q)! }));
    }
    return job.slides
      .map((s) => ({
        key: `s${s.index}`,
        slide: s.index as number | undefined,
        question: undefined as string | undefined,
        cards: cards.filter((c) => c.slide === s.index),
      }))
      .filter((g) => showEmpty || g.cards.length);
  }, [job, cards, showEmpty]);

  const ticked = cards.filter((c) => c.include);
  const reviews = ticked.reduce((n, c) => n + new Set(c.text.match(/\{\{c\d+::/g) ?? []).size, 0);

  // Online every visitor brings a key; on your own computer only when .env.local has none.
  const needsKey = config.online || !config.serverKey;
  /** Why Claude Desktop can't write this lecture's cards, if it can't: it needs the add-on. */
  const claudeUnavailable = config.inAnki ? undefined : "Only in the Anki add-on.";
  /** The AI the setup screen has picked: none until the student picks one, nor one that can't do this lecture. */
  const chosenAi = ai === "claude" && claudeUnavailable ? null : ai;
  const keyPanel = (openWithoutKey: boolean) => (
    <KeyPanel
      apiKey={apiKey}
      setApiKey={setApiKey}
      open={keyOpen}
      setOpen={setKeyOpen}
      online={config.online}
      openWithoutKey={openWithoutKey}
    />
  );

  function showKey() {
    setKeyOpen(true);
    requestAnimationFrame(() => document.getElementById("key")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  return (
    <main>
      <header className="top">
        <h1>Next-gen Card Creator</h1>
        {stage === "upload" && config.online && (
          <nav aria-label="Main" className="top-nav">
            <a href="#how">How it works</a>
            <a href="#addon">Anki add-on</a>
          </nav>
        )}
        {/* The website has only Gemini, so it needs the key from the start. */}
        {stage === "upload" && config.online && !apiKey && (
          <a
            href="#key"
            className="key-pill"
            onClick={(e) => {
              e.preventDefault();
              showKey();
            }}
          >
            Google AI Studio key needed
          </a>
        )}
        {job && <span className="job">{job.name}</span>}
        {job && config.online && (
          <button className="link" onClick={deleteMyFiles} title="Remove this lecture's slides and cards from the server now">
            Delete my files now
          </button>
        )}
        {job && (
          // A full page load on purpose: it resets every piece of state. "?" keeps the page's own
          // address, which in the add-on isn't the site root.
          <a className="link" href="?">
            New lecture
          </a>
        )}
      </header>

      {/* The setup screen has its own, under the choice of AI. Cards from Claude ask Claude, not the key. */}
      {(stage === "generating" || (stage === "review" && !byClaude)) && needsKey && keyPanel(true)}

      {error && <p className="error">{error}</p>}
      {notice && <p className="notice">{notice}</p>}

      {stage === "upload" && (
        <Landing
          busy={busy}
          upload={upload}
          online={config.online}
          keyLine={
            config.inAnki ? (
              <p className="key-line">
                Cards are written by Gemini, with your own free Google AI Studio key, or by Claude, with your Claude plan in
                the Claude Desktop app. You choose after picking the PDF.
              </p>
            ) : (
              needsKey && (
                <>
                  <p className="key-line">
                    {apiKey
                      ? "Your Google AI Studio key is saved."
                      : "Cards are written by Gemini, with your own free Google AI Studio key."}{" "}
                    <button className="link" onClick={showKey}>
                      {apiKey ? "Change it" : "Set up your key"}
                    </button>
                  </p>
                  {keyOpen && keyPanel(false)}
                </>
              )
            )
          }
        />
      )}

      {stage === "setup" && job && (
        <section className="setup">
          <p>{uploadSummary(job)}</p>
          {uploaded.length > 0 && (
            <button
              className="link setup-switch"
              disabled={busy}
              onClick={() => upload(uploaded, job.mode === "csbl" ? "lecture" : "csbl")}
            >
              {busy
                ? "Reading the files again…"
                : job.mode === "csbl"
                  ? "These are lecture slides, not questions"
                  : "These are questions to answer, not lecture slides"}
            </button>
          )}
          <label>
            Lecture type <small>(my guess, change it if wrong)</small>
            <select value={type} onChange={(e) => setType(e.target.value as LectureType)} disabled={job.mode === "csbl"}>
              {LECTURE_TYPES.filter((t) => (job.mode === "csbl") === (t === "csbl")).map((t) => (
                <option key={t} value={t}>
                  {LECTURE_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </label>
          <DeckAndTags deck={deck} setDeck={setDeck} tags={tags} setTags={setTags} decks={decks} />
          <fieldset className="ai-choice">
            <legend>Which AI writes the cards?</legend>
            <AiOption
              value="gemini"
              chosen={chosenAi}
              choose={chooseAi}
              name="Google AI Studio"
              about="Gemini, with your own free key from Google."
              ready={!needsKey || !!apiKey}
              status={
                apiKey
                  ? `Your key ending …${apiKey.slice(-4)} is saved.`
                  : !needsKey
                    ? "Using the key in .env.local on this computer."
                    : "Needs a key first: about 2 minutes to set up."
              }
            />
            <AiOption
              value="claude"
              chosen={chosenAi}
              choose={chooseAi}
              name="Claude Desktop"
              about="Claude, with your own Claude plan, in the Claude Desktop app."
              ready={!!claudeDesktop && claudeConnected}
              unavailable={claudeUnavailable}
              status={
                !claudeDesktop
                  ? "Needs Claude Desktop first: two steps, a few minutes."
                  : claudeConnected
                    ? "Ready."
                    : "Claude Desktop is installed: one more step below."
              }
            />
          </fieldset>
          {chosenAi === "gemini" && keyPanel(needsKey)}
          {chosenAi === "claude" && (
            <ClaudeSetup
              installed={!!claudeDesktop}
              connected={claudeConnected}
              recheck={recheckClaude}
              install={() => backend.installClaudeExtension()}
              showFile={() => backend.showClaudeExtension()}
            />
          )}
          <div className="make-buttons">
            <button className="primary" disabled={!chosenAi} onClick={chosenAi === "claude" ? makeWithClaude : generateAll}>
              {chosenAi === "claude" ? "Make cards with Claude" : chosenAi === "gemini" ? "Make cards with Gemini" : "Choose an AI first"}
            </button>
          </div>
        </section>
      )}

      {stage === "claude" && job && claude && (
        <ClaudeProgress
          claude={claude}
          lectureName={job.name}
          questionSet={job.mode === "csbl"}
          openAgain={makeWithClaude}
          cancel={() => {
            setClaude(null);
            setStage("setup");
          }}
        />
      )}

      {stage === "generating" && job && writing && (
        <WritingProgress writing={writing} lecture={job.mode === "lecture"} slideCount={job.slides.length} inAnki={!!config.inAnki} />
      )}

      {stage === "review" && job && (
        <>
          <section className="bar">
            <DeckAndTags deck={deck} setDeck={setDeck} tags={tags} setTags={setTags} decks={decks} />
            <span>
              {ticked.length} of {cards.length} cards ticked · {count(reviews, "review")}
            </span>
            {failedSlides.length > 0 && (
              <button className="link danger-text" disabled={busy} onClick={retryFailed}>
                {busy ? "Retrying…" : `Retry failed slides (${failedSlides.map((s) => s + 1).join(", ")})`}
              </button>
            )}
            {job.mode === "lecture" && (
              <label className="inline">
                <input type="checkbox" checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} /> show
                slides with no cards
              </label>
            )}
            {addIsLatest ? (
              <button className="link" disabled={undoingAdd} onClick={undoAdd} title="Take the cards you just added back out of Anki · Ctrl+Z">
                {undoingAdd ? "Undoing…" : "↶ Undo add to Anki"}
              </button>
            ) : (
              <button className="link" disabled={!undoCount} onClick={undo} title="Undo the last change · Ctrl+Z">
                ↶ Undo{undoCount ? ` (${undoCount})` : ""}
              </button>
            )}
            {selected.size > 0 && (
              <>
                <button className="tool" disabled={selected.size < 2} onClick={combineSelected}>
                  Combine {selected.size} selected into one card
                </button>
                <button className="link" onClick={() => setSelected(new Set())}>
                  Clear selection
                </button>
              </>
            )}
            {/* Once the cards have changed, Undo is theirs again; the add can still be taken back here. */}
            {lastAdd && !addIsLatest && (
              <button className="link" disabled={undoingAdd} onClick={undoAdd} title="Take the cards you last added back out of Anki">
                {undoingAdd ? "Undoing…" : "↶ Undo add to Anki"}
              </button>
            )}
            <button className="primary" onClick={exportApkg} disabled={busy || exporting || undoingAdd || !ticked.length}>
              {exporting
                ? config.inAnki
                  ? "Adding…"
                  : "Exporting…"
                : justAdded
                  ? config.inAnki
                    ? "Added ✓"
                    : "Exported ✓"
                  : config.inAnki
                    ? "Add to Anki"
                    : "Export .apkg"}
            </button>
          </section>

          {summary.length > 0 && (
            <section className="summary">
              <h2>Key points</h2>
              <ul>
                {summary.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
            </section>
          )}

          {readings.length > 0 && (
            <details className="readings" open={readings.some((r) => !r.ok && !r.uploaded)}>
              <summary>
                Reading material: {readings.filter((r) => r.ok).length} of {readings.length} could be used
              </summary>
              <ul>
                {readings.map((r) => (
                  <li key={r.url}>
                    {r.ok ? "✓" : "✗"}{" "}
                    {r.file ? (
                      <span>{r.title}</span>
                    ) : (
                      <a href={r.url} target="_blank" rel="noreferrer">
                        {r.title}
                      </a>
                    )}
                    {r.file && <span className="muted"> · your file</span>}
                    {r.problem && <span className="muted"> · {r.problem}</span>}
                    {r.truncated && <span className="muted"> · very long, only the first part was used</span>}
                    {r.uploaded && <span className="muted"> · your upload{r.carded ? "" : ": cards not made yet"}</span>}
                    {!r.ok && (
                      <label className="upload">
                        <input
                          type="file"
                          accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                          disabled={!!uploadingUrl}
                          onChange={(e) => {
                            void uploadReading(r.url, e.target.files?.[0]);
                            e.target.value = "";
                          }}
                        />
                        {uploadingUrl === r.url ? "Reading file…" : "Upload PDF or Word instead"}
                      </label>
                    )}
                  </li>
                ))}
              </ul>
              {readings.some((r) => r.uploaded && r.ok && !r.carded) && (
                <button className="primary" disabled={busy} onClick={addFromUploads}>
                  {busy
                    ? "Making cards…"
                    : `Add cards from ${readings.filter((r) => r.uploaded && r.ok && !r.carded).length} uploaded reading(s)`}
                </button>
              )}
            </details>
          )}

          {groups.map((g) => (
            <section key={g.key} className="group">
              <div className="source">
                {g.slide !== undefined ? (
                  <>
                    {/* eslint-disable-next-line @next/next/no-img-element -- local slide renders, no optimisation needed */}
                    <img
                      src={backend.slideUrl(job.id, g.slide)}
                      alt={`Slide ${g.slide + 1}`}
                      onClick={() => setBigSlide(g.slide!)}
                    />
                    <div className="source-actions">
                      <span>Slide {g.slide + 1}</span>
                      <button className="link" disabled={busy} onClick={() => regenerateSlide(g.slide!)}>
                        Regenerate
                      </button>
                      <button className="link" onClick={() => addCard(g.slide)}>
                        + Card
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="question">{g.question}</p>
                    <button className="link" onClick={() => addCard(undefined, g.question)}>
                      + Card
                    </button>
                  </>
                )}
              </div>
              <div className="cards">
                {g.cards.length === 0 && <p className="muted">No cards for this slide.</p>}
                {g.cards.map((c) => (
                  <CardEditor
                    key={c.id}
                    card={c}
                    jobId={job.id}
                    isLecture={job.mode === "lecture"}
                    canAddImages={!config.online}
                    update={update}
                    remove={remove}
                    combining={selected.has(c.id)}
                    toggleCombine={toggleSelect}
                    ask={askAbout}
                    waiting={asks.filter((a) => a.cardId === c.id)}
                    cancelAsk={cancelAsk}
                    addDefinition={addDefinition}
                    addExplanation={addExplanation}
                    addPicture={addPicture}
                    openPicker={() => setPicker({ cardId: c.id, slide: c.slide ?? 0 })}
                  />
                ))}
              </div>
            </section>
          ))}
        </>
      )}

      {bigSlide !== null && job && (
        <div className="lightbox" onClick={() => setBigSlide(null)}>
          {/* eslint-disable-next-line @next/next/no-img-element -- local slide render */}
          <img src={backend.slideUrl(job.id, bigSlide)} alt="" />
        </div>
      )}

      {picker && job && (
        <ImagePicker
          jobId={job.id}
          slideCount={job.slides.length}
          start={picker.slide}
          onWhole={(slide) => {
            addImage(picker.cardId, { id: crypto.randomUUID(), slide, front: false });
            setPicker(null);
          }}
          onCrop={async (picture) => {
            await addPicture(picker.cardId, picture);
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}

      {toast && (
        <div className={`toast ${toast.bad ? "bad" : ""}`} role={toast.bad ? "alert" : "status"}>
          <span>
            {!toast.bad && "✓ "}
            {toast.text}
          </span>
          <button className="link" aria-label="Dismiss" onClick={() => setToast(null)}>
            ×
          </button>
        </div>
      )}

      {waitingForClaude && (
        <>
          <AsksDock asks={asks} sent={asksSent} send={sendAsksToClaude} cancelOne={cancelAsk} cancel={() => changeAsks(() => [])} />
          {/* Room at the end of the page, so the dock never hides the last card. */}
          <div className="asks-room" aria-hidden="true" />
        </>
      )}
    </main>
  );
}

/** "24 slides from 2 files", or "Questions from Week 3 case · 2 reading files · 4 links". */
function uploadSummary(job: Job): string {
  const files = job.sources?.length ?? 1;
  if (job.mode === "lecture") return `${count(job.slides.length, "slide")}${files > 1 ? ` from ${files} files` : ""}`;
  const parts = [`Questions + reading material: questions from “${job.name}”`];
  if (job.readingFiles?.length) parts.push(count(job.readingFiles.length, "reading file"));
  parts.push(`${count(job.links?.length ?? 0, "link")} to readings`);
  return parts.join(" · ");
}

/**
 * Roughly how long one request takes, in seconds: the AI plans for a while, then writes slide by slide.
 * Gemini 3.6 Flash at high thinking did 34 slides in about 30 s (2026-10-23); a free key can be slower.
 */
const expectedSeconds = (b: BatchState) => (b.slides.length ? 20 + 2 * b.slides.length : 180);

/**
 * The share of a request that its progress shows is done. Planning shows nothing, so the cards
 * arriving (slide by slide) count from halfway, and the check afterwards is nearly the end.
 */
function workDone(b: BatchState, p: Progress): number {
  if (p.stage === "checking") return 0.92;
  if (p.stage !== "writing" || p.slide === undefined || !b.slides.length) return 0;
  return 0.5 + 0.42 * Math.min(Math.max((p.slide - b.slides[0]) / b.slides.length, 0), 1);
}

/**
 * How much of a request is done: the larger of what the AI has shown and the clock, which moves
 * steadily up to the expected time and then slows, so the bar never stalls or reaches the end on its own.
 */
function batchShare(b: BatchState, now: number): number {
  if (b.done) return 1;
  if (!b.started) return 0;
  const t = (now - b.started) / 1000 / expectedSeconds(b);
  const byTime = t <= 1 ? 0.8 * t : 0.8 + 0.15 * (1 - Math.exp(1 - t));
  return Math.min(Math.max(byTime, b.work ?? 0), 0.97);
}

/** "about 3 minutes", "under a minute". */
const minutes = (seconds: number) => (seconds < 60 ? "under a minute" : `about ${count(Math.round(seconds / 60), "minute")}`);

/**
 * While the AI writes the cards, which can take minutes: how far along it is (a percentage and the
 * time left), the cards so far, and what is happening now, so it never looks frozen.
 */
function WritingProgress({
  writing,
  lecture,
  slideCount,
  inAnki,
}: {
  writing: Writing;
  lecture: boolean;
  slideCount: number;
  inAnki: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const { batches } = writing;
  const active = batches.filter((b) => !b.done && b.progress);
  const stage = (s: Progress["stage"]) => active.map((b) => b.progress!).find((p) => p.stage === s);
  const cards = batches.reduce((n, b) => n + (b.cards ?? 0), 0);
  const fraction = batches.reduce((n, b) => n + batchShare(b, now), 0) / batches.length;

  const writingNow = stage("writing");
  const retrying = stage("retrying");
  const checking = stage("checking");
  const readings = stage("readings");
  const thought = stage("thinking");
  const latestSlide = Math.max(0, ...active.map((b) => (b.progress?.stage === "writing" ? (b.progress.slide ?? 0) : 0)));
  const message =
    retrying?.stage === "retrying"
      ? `The AI is busy right now, so this waits ${retrying.seconds} seconds and tries again.`
      : writingNow
        ? lecture && latestSlide
          ? `Writing cards… up to slide ${latestSlide} of ${slideCount}`
          : "Writing cards…"
        : checking?.stage === "checking"
          ? `Tidying ${count(checking.cards, "card")} that broke the card rules…`
          : readings?.stage === "readings"
            ? `Opening the readings (${readings.done} of ${readings.total})…`
            : lecture && cards > 0
              ? "The AI is planning the cards for the rest of the slides."
              : lecture
                ? `The AI is reading ${count(slideCount, "slide")} and planning the cards.`
                : "The AI is reading the questions and readings and planning the cards.";

  const seconds = Math.max(0, Math.floor((now - writing.started) / 1000));
  const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  // Time left from the pace so far; until there is some, the usual time for this many slides.
  const usual = Math.ceil(batches.length / SETTINGS.atOnce) * Math.max(...batches.map(expectedSeconds));
  const timeLeft =
    seconds >= 15 && fraction >= 0.05
      ? `${minutes((seconds * (1 - fraction)) / fraction)} left`
      : `usually ${minutes(usual)}${lecture ? ` for ${count(slideCount, "slide")}` : ""}`;

  return (
    <section className="setup writing" aria-live="polite">
      <p className="writing-now">
        <span className="spinner" aria-hidden="true" />
        {message}
      </p>
      {thought?.stage === "thinking" && !writingNow && !retrying && (
        <p className="writing-thought">Thinking: {thought.note}</p>
      )}
      <div className="writing-bar">
        <progress value={fraction} max={1} aria-label="Cards written" />
        <strong>{Math.floor(fraction * 100)}%</strong>
      </div>
      <p className="writing-meta">
        {elapsed} so far · {timeLeft}
        {cards > 0 && ` · ${count(cards, "card")} written`}
        {" · "}
        {inAnki
          ? "You can minimise this window and keep using Anki while this runs."
          : "Keep this page open while this runs."}
      </p>
    </section>
  );
}

/**
 * Define / Explain questions waiting for Claude Desktop, docked in the corner of the window so it
 * stays in view while the student reviews; they're sent together when the student is ready.
 */
function AsksDock({
  asks,
  sent,
  send,
  cancelOne,
  cancel,
}: {
  asks: ClaudeQuestion[];
  sent: boolean;
  send: () => void;
  cancelOne: (id: string) => void;
  cancel: () => void;
}) {
  const shown = asks.slice(0, 4);
  return (
    <aside className="asks-dock" aria-live="polite">
      <div className="asks-head">
        {sent && <span className="spinner" aria-hidden="true" />}
        <strong>{sent ? `Sent to Claude: ${count(asks.length, "term")}` : `${count(asks.length, "term")} waiting for Claude`}</strong>
      </div>
      <ul className="asks-terms">
        {shown.map((a) => (
          <li key={a.id}>
            <span>
              {a.kind === "define" ? "Define" : "Explain"} “{a.term}”
            </span>
            <button className="icon" aria-label={`Don't ask about ${a.term}`} title="Don't ask about this" onClick={() => cancelOne(a.id)}>
              ✕
            </button>
          </li>
        ))}
        {asks.length > shown.length && <li>and {asks.length - shown.length} more</li>}
      </ul>
      <p className="asks-help">
        {sent ? (
          <>
            In Claude Desktop, press <strong>Enter</strong>. The first time only, choose <strong>Always allow</strong>. The
            answers then go on the cards by themselves, and terms you add meanwhile go along too.
          </>
        ) : (
          <>Claude Desktop didn&apos;t open for these yet. Press Ask Claude to send them.</>
        )}
      </p>
      <div className="asks-actions">
        <button className={sent ? "secondary" : "primary"} onClick={send}>
          {sent ? "Open Claude again" : "Ask Claude"}
        </button>
        <button className="link" onClick={cancel}>
          Cancel
        </button>
      </div>
    </aside>
  );
}

/**
 * While Claude Desktop writes the cards: first a reminder to press Enter there, then how many
 * slides Claude has read and cards it has written, until the cards arrive.
 */
function ClaudeProgress({
  claude,
  lectureName,
  questionSet,
  openAgain,
  cancel,
}: {
  claude: ClaudeRun;
  lectureName: string;
  questionSet: boolean;
  openAgain: () => void;
  cancel: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const s = claude.status;
  const seconds = Math.max(0, Math.floor((now - claude.started) / 1000));
  const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  // Reading the slides is most of the work; the rest waits for the finished cards.
  // A question set has no slides to count: the bar stays away and the line says what Claude is at.
  const fraction = s && !questionSet ? Math.min((s.slidesSeen / Math.max(s.slideCount, 1)) * 0.95, 0.95) : 0;

  return (
    <section className="setup writing" aria-live="polite">
      <p className="writing-now">
        <span className="spinner" aria-hidden="true" />
        {!s
          ? "Waiting for Claude: press Enter in Claude Desktop to start."
          : questionSet
            ? s.cardsSoFar
              ? "Claude is checking the cards against the rules…"
              : "Claude is reading the questions and the reading material, and writing the cards…"
            : `Claude is writing the cards… ${s.slidesSeen} of ${s.slideCount} slides read`}
      </p>
      {s && !questionSet && (
        <div className="writing-bar">
          <progress value={fraction} max={1} aria-label="Slides read" />
          <strong>{Math.floor(fraction * 100)}%</strong>
        </div>
      )}
      <p className="writing-meta">
        {elapsed} so far{s ? ` · ${count(s.cardsSoFar, "card")} written` : ""} · The cards open here when Claude is done. You can
        minimise this window and keep using Anki.
      </p>
      {!s && (
        <p className="writing-meta">
          {claude.opened ? (
            <>Claude Desktop should have opened with the message “{runMessage(lectureName, "…", questionSet)}” ready to send.</>
          ) : (
            <>Claude Desktop didn&apos;t open. It needs to be installed, with the Next-gen Card Creator extension added.</>
          )}{" "}
          <button className="link" onClick={openAgain}>
            Open Claude again
          </button>
        </p>
      )}
      {!s && claude.opened && (
        <p className="writing-meta">
          The first time, Claude asks permission to use Card Creator. Choose <strong>Always allow</strong> and it won&apos;t ask
          again.
        </p>
      )}
      <button className="link" onClick={cancel}>
        Cancel
      </button>
    </section>
  );
}

/** The upload screen. Online it is also the landing page, so it explains the app below the drop zone. */
function Landing({
  busy,
  upload,
  online,
  keyLine,
}: {
  busy: boolean;
  upload: (files: FileList | null) => void;
  online: boolean;
  keyLine: React.ReactNode;
}) {
  const [over, setOver] = useState(false);

  return (
    <div className="landing">
      <section className="hero">
        <h2>Turn a lecture PDF into Anki cloze cards</h2>
        <p className="lede">
          Next-gen Card Creator reads every slide and writes short, high-yield cloze cards. You check each one, then export
          straight into Anki.
        </p>
        <label
          className={`drop ${busy ? "busy" : ""} ${over ? "over" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            if (!busy) upload(e.dataTransfer.files);
          }}
        >
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
            <path d="M14 3v5h5" />
            <path d="M12 18v-6" />
            <path d="m9 15 3-3 3 3" />
          </svg>
          <strong>{busy ? "Reading PDF…" : "Choose a lecture PDF"}</strong>
          <span>
            or drop it here. Studying from a set of questions instead? Choose the questions together with any reading
            material.
          </span>
          <span className="drop-button">Choose PDF</span>
          <input type="file" accept="application/pdf" multiple onChange={(e) => upload(e.target.files)} disabled={busy} />
        </label>
        {keyLine}
        <p className="legal-line">
          Next-gen Card Creator · © 2026 its developers · Free software with no warranty, under the{" "}
          <a href={`${SOURCE_URL}/blob/main/LICENSE`} target="_blank" rel="noreferrer">
            AGPL-3.0
          </a>{" "}
          ·{" "}
          <a href={SOURCE_URL} target="_blank" rel="noreferrer">
            Source code
          </a>
        </p>
      </section>

      {online && (
        <>
          <section id="how" className="how">
            <h2>How it works</h2>
            <ol>
              <li>
                <span>Step 1</span>
                <h3>Upload the lecture</h3>
                <p>Pick the lecture type, deck and tags. Gemini writes the cards with your own free Google AI Studio key.</p>
              </li>
              <li>
                <span>Step 2</span>
                <h3>Review every card</h3>
                <p>Each card shows its front and back, with its slide. Highlight words to blank or define them.</p>
              </li>
              <li>
                <span>Step 3</span>
                <h3>Export to Anki</h3>
                <p>Download the .apkg and double-click it. Exporting again later updates the cards you already have.</p>
              </li>
            </ol>
          </section>

          <section className="example">
            <h2>From one slide</h2>
            <div className="example-row">
              <div className="example-slide" aria-label="Example lecture slide">
                <div>
                  <strong>Signs of dysphagia</strong>
                  <ul>
                    <li>Coughing/choking/throat clearing on oral intake</li>
                    <li>Recurrent chest infections</li>
                    <li>Wet, gurgly voice during/after oral intake</li>
                    <li>Poor saliva control</li>
                    <li>Poor oral intake</li>
                  </ul>
                </div>
                <div className="example-picture" />
              </div>
              <svg width="40" height="24" viewBox="0 0 40 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label="becomes" className="example-arrow">
                <path d="M2 12h34" />
                <path d="m28 4 8 8-8 8" />
              </svg>
              <div className="example-card">
                <div>
                  <span className="side-label">Front</span>
                  <p>
                    A classic bedside vocal sign of post-stroke <b>dysphagia</b> after oral intake is a{" "}
                    <span className="example-blank">[…]</span>.
                  </p>
                </div>
                <div>
                  <span className="side-label">Back</span>
                  <p className="example-answer">wet, gurgly voice</p>
                  <p className="example-def">
                    <b>dysphagia</b>: Difficulty or discomfort in swallowing, commonly seen following a stroke.
                  </p>
                </div>
              </div>
            </div>
          </section>

          <section id="addon" className="addon">
            <div>
              <h2>Rather make cards inside Anki?</h2>
              <p>
                The Anki add-on adds cards straight to your collection with no export, checks for cards you already have,
                lets you crop slides and paste pictures, and shows no ads.
              </p>
            </div>
            <span className="soon">Anki add-on coming soon</span>
          </section>

          <footer className="landing-foot">
            <span>Your files are deleted within 48 hours. Your key stays in this browser.</span>
            <span>Cards are written by AI and can be wrong. They are not medical advice.</span>
            <a href="https://ai.google.dev/gemini-api/terms" target="_blank" rel="noreferrer">
              Gemini API terms
            </a>
          </footer>
        </>
      )}
    </div>
  );
}

/** One AI on the setup screen: a radio box with what it is and whether it's ready to use. */
function AiOption({
  value,
  chosen,
  choose,
  name,
  about,
  ready,
  status,
  unavailable,
}: {
  value: AiChoice;
  chosen: AiChoice | null;
  choose: (c: AiChoice) => void;
  name: string;
  about: string;
  ready: boolean;
  status: string;
  /** Why it can't be used for this lecture, if it can't. */
  unavailable?: string;
}) {
  return (
    <label className={`ai-option ${chosen === value ? "chosen" : ""} ${unavailable ? "unavailable" : ""}`}>
      <input type="radio" name="ai" value={value} checked={chosen === value} disabled={!!unavailable} onChange={() => choose(value)} />
      <span>
        <strong>{name}</strong>
        <span>{about}</span>
        <small className={unavailable ? "" : ready ? "ready" : "needs-setup"}>
          {unavailable ?? (ready ? `✓ ${status}` : status)}
        </small>
      </span>
    </label>
  );
}

/** Where the user pastes their own Google AI Studio (Gemini) key, with the steps to get one. */
function KeyPanel({
  apiKey,
  setApiKey,
  open,
  setOpen,
  online,
  openWithoutKey,
}: {
  apiKey: string;
  setApiKey: (k: string) => void;
  open: boolean;
  setOpen: (o: boolean) => void;
  online: boolean;
  /** Stay open until a key is saved (when cards can't be made without one). */
  openWithoutKey: boolean;
}) {
  const [draft, setDraft] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [show, setShow] = useState(false);

  function save() {
    const key = draft.trim();
    void backend.saveKey(key);
    setApiKey(key);
    setDraft("");
    setOpen(false);
  }

  function remove() {
    void backend.saveKey("");
    setApiKey("");
  }

  const where = online ? "in this browser" : "on this computer";

  return (
    <details
      id="key"
      className="keybox"
      open={open || (openWithoutKey && !apiKey)}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        {apiKey ? `Your Google AI Studio key: saved ${where} ✓` : "Your Google AI Studio key: needed before Gemini can make cards"}
      </summary>

      {apiKey && (
        <p>
          A key ending in <strong>…{apiKey.slice(-4)}</strong> is saved {where} only.{" "}
          <button className="link danger-text" onClick={remove}>
            Remove it
          </button>
        </p>
      )}

      <p>
        Gemini, Google&apos;s AI, writes the cards with <em>your</em> own key from Google AI Studio, so they count against your
        own allowance. The key is free (with a daily limit), or paid if you turn on billing for it (a few cents a lecture).
        Getting one takes about two minutes:
      </p>
      <ol className="key-steps">
        <li>
          Open{" "}
          <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">
            aistudio.google.com/apikey
          </a>{" "}
          and sign in with a Google account.
        </li>
        <li>
          If a key is already listed, click its copy button and skip to step 5. Otherwise click{" "}
          <strong>Create API key</strong>.
          <StepPicture n={1} alt="Google AI Studio's API Keys page, with an existing key's copy button and the Create API key button circled" />
        </li>
        <li>
          Give the key any name, keep the project it suggests, and press <strong>Create key</strong>.
          <StepPicture n={2} alt="The Create a new key box, with Create key circled" />
        </li>
        <li>
          Press <strong>Copy key</strong>. The key is long and starts with <code>AQ.</code> (older keys start with{" "}
          <code>AIza</code>).
          <StepPicture n={3} alt="The API key details box, with Copy key circled" />
        </li>
        <li>
          Paste it below, tick the box, and press <strong>Save key</strong>.
          <StepPicture n={4} alt="The key pasted into the box below, the box ticked, and Save key circled" />
        </li>
      </ol>

      <div className="keyrow">
        <input
          type={show ? "text" : "password"}
          value={draft}
          placeholder="Paste your Google AI Studio key here"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
        />
        <label className="inline">
          <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> show
        </label>
        <button className="primary" disabled={draft.trim().length < 20 || !agreed} onClick={save}>
          Save key
        </button>
      </div>
      <label className="inline agree">
        <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} /> I am 18 or older, I&apos;ve
        read the notes below, and I agree to Google&apos;s Gemini API terms.
      </label>

      <h3>Good to know</h3>
      <ul>
        <li>
          {online ? (
            <>
              <strong>Your key is kept in this browser.</strong> This site&apos;s server never stores or logs it; it is sent to
              Google only when you make cards. Like anything in your browser it can be read by scripts on this page, and the
              page shows Google ads, so use a key you can replace, and don&apos;t save it on a shared computer.
              &ldquo;Remove it&rdquo; clears it.
            </>
          ) : (
            <>
              <strong>Your key stays on this computer.</strong> It is saved inside this app and sent only to Google when you
              make cards. &ldquo;Remove it&rdquo; clears it.
            </>
          )}
        </li>
        <li>
          <strong>Free keys have a daily limit</strong> (about 20 requests per model a day). A lecture uses one to three. If it
          runs out, wait until tomorrow, turn on billing for your key in Google AI Studio, or choose Claude Desktop.
        </li>
        <li>
          <strong>Privacy on a free key:</strong> Google may use what you send to improve its products, and people at Google may
          read it. Upload only material you&apos;re allowed to share with Google: nothing personal or confidential, and no
          slides your university says not to share. Keys with billing on aren&apos;t used this way.
        </li>
        <li>
          <strong>Where you live:</strong> Google&apos;s terms say apps like this may only use keys with billing on for people in
          the EEA, Switzerland or the UK.
        </li>
        <li>
          <strong>Check the cards.</strong> They are a study aid written by AI and can be wrong. They are not medical advice.
        </li>
        <li>
          <a href="https://ai.google.dev/gemini-api/terms" target="_blank" rel="noreferrer">
            Google&apos;s Gemini API terms
          </a>{" "}
          apply to your key. Next-gen Card Creator isn&apos;t made or endorsed by Google.
        </li>
      </ul>
    </details>
  );
}

/**
 * The steps to make cards with Claude Desktop: install it, add the Card Creator extension that
 * ships inside the add-on (scripts/build-mcpb.mjs), then press Enter in Claude and allow the tool.
 */
function ClaudeSetup({
  installed,
  connected,
  recheck,
  install,
  showFile,
}: {
  installed: boolean;
  connected: boolean;
  recheck: () => Promise<unknown>;
  install: () => Promise<"opened" | "shown" | "missing">;
  showFile: () => Promise<void>;
}) {
  const ready = installed && connected;
  const [open, setOpen] = useState(!ready);
  const [installResult, setInstallResult] = useState<"opened" | "shown" | "missing" | "">("");
  const [help, setHelp] = useState(false);

  // The steps tick themselves off: look again every few seconds until both are done.
  useEffect(() => {
    if (ready) return;
    const timer = setInterval(() => void recheck(), 3000);
    return () => clearInterval(timer);
  }, [ready, recheck]);

  return (
    <details id="claude-setup" className="keybox" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{ready ? "Claude Desktop: ready ✓ (the setup steps, if you need them)" : "Set up Claude Desktop: two steps, once"}</summary>
      <p>
        Claude writes the cards in the Claude Desktop app, with your own Claude plan (Free, Pro or Max): no key, and nothing
        to pay here.
      </p>
      <ol className="key-steps">
        <li>
          <strong>Get Claude Desktop</strong> from{" "}
          <a href="https://claude.ai/download" target="_blank" rel="noreferrer">
            claude.ai/download
          </a>
          , install it and sign in.{" "}
          {installed ? <small className="ready">✓ Done</small> : <small className="muted">This ticks itself once it&apos;s installed.</small>}
        </li>
        <li>
          <strong>Add Card Creator to Claude:</strong>{" "}
          <button className="secondary" disabled={!installed} onClick={async () => setInstallResult(await install())}>
            Add to Claude
          </button>{" "}
          {connected ? (
            <small className="ready">✓ Done</small>
          ) : installResult === "opened" ? (
            <small className="muted">
              Claude Desktop shows Next-gen Card Creator: press <strong>Install</strong> there.{" "}
              {!help && (
                <button className="link" onClick={() => setHelp(true)}>
                  No Install box?
                </button>
              )}
            </small>
          ) : null}
          {installResult === "missing" && <span className="error-text"> The extension file is missing from the add-on. Reinstall the add-on.</span>}
          {!connected && (installResult === "shown" || (installResult === "opened" && help)) && (
            <small className="muted step-help">
              {installResult === "shown" ? "Claude Desktop couldn't be opened for you, so add it by hand: in" : "In"} Claude Desktop open <strong>Settings → Extensions → Advanced settings</strong>, press{" "}
              <strong>Install Extension…</strong> and choose <code>next-gen-card-creator.mcpb</code> (
              <button className="link" onClick={() => void showFile()}>
                show the file
              </button>
              ). Already added? Quit and reopen Claude Desktop.
            </small>
          )}
        </li>
      </ol>
      <p>
        Then, for each lecture, press <strong>Make cards with Claude</strong>: Claude Desktop opens with the message typed, and you
        press <strong>Enter</strong>. The first time, Claude asks to use Next-gen Card Creator: choose <strong>Always allow</strong>.
      </p>
      <h3>Good to know</h3>
      <ul>
        <li>
          <strong>Tip:</strong> choose <strong>Haiku</strong> in Claude&apos;s model menu (beside the message box) for faster cards
          and less of your usage, with cards about as good.
        </li>
        <li>
          <strong>Usage:</strong> a lecture counts toward your Claude plan&apos;s usage limits, like any chat with pictures. A long
          lecture can use up a Free plan&apos;s allowance for a few hours.
        </li>
        <li>
          <strong>Define and Explain</strong> on cards Claude made are answered by Claude too: Claude Desktop opens with the
          questions ready, and you press Enter.
        </li>
        <li>
          <strong>Your slides go to Anthropic</strong>, the company that makes Claude, under your Claude account&apos;s terms and
          privacy settings. Upload only material you&apos;re allowed to share.
        </li>
        <li>
          <strong>Check the cards.</strong> They are a study aid written by AI and can be wrong. They are not medical advice.
        </li>
        <li>Next-gen Card Creator isn&apos;t made or endorsed by Anthropic.</li>
      </ul>
    </details>
  );
}

/**
 * A screenshot for the Google AI Studio key steps (public/key-steps/gemini; the add-on build copies
 * them next to its page, so the address is relative). The key in them is a placeholder.
 */
function StepPicture({ n, alt }: { n: number; alt: string }) {
  // Shown at about 60% of the screenshot's size, so the page and the dialogs look the same scale.
  const width = { 1: 560, 2: 315, 3: 318, 4: 457 }[n];
  // eslint-disable-next-line @next/next/no-img-element -- a fixed local picture, the same in the website and the add-on
  return <img className="step-picture" src={`key-steps/gemini/${n}.png`} alt={alt} loading="lazy" style={{ width }} />;
}

function DeckAndTags(props: {
  deck: string;
  setDeck: (s: string) => void;
  tags: string;
  setTags: (s: string) => void;
  decks: string[];
}) {
  return (
    <>
      <label>
        Deck
        <input list="decks" value={props.deck} onChange={(e) => props.setDeck(e.target.value)} size={48} className="deck-input" />
        <datalist id="decks">
          {props.decks.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
      </label>
      <label>
        Tags <small>(space-separated; CardMaker is always added)</small>
        <input value={props.tags} onChange={(e) => props.setTags(e.target.value)} size={28} className="tags-input" />
      </label>
    </>
  );
}

/** The floating toolbar: over selected words, or over a blank that was clicked. */
type FloatingTool = { kind: "selection" | "blank"; left: number; top: number; blank?: number };

/** Room the floating toolbar needs above the line it points at. */
const TOOLBAR_HEIGHT = 42;

/**
 * One card, laid out the way Anki shows it: the front (cloze text, edited by selecting words)
 * beside the back (Extra, definitions, pictures).
 */
function CardEditor({
  card,
  jobId,
  isLecture,
  canAddImages,
  update,
  remove,
  combining,
  toggleCombine,
  ask,
  waiting,
  cancelAsk,
  addDefinition,
  addExplanation,
  addPicture,
  openPicker,
}: {
  card: Card;
  jobId: string;
  isLecture: boolean;
  /** Desktop and local only; online the card still shows its own slide. */
  canAddImages: boolean;
  update: (id: string, patch: Partial<Card>, key?: string) => void;
  remove: (id: string) => void;
  combining: boolean;
  toggleCombine: (id: string) => void;
  /** The answer, or null when the question waits for Claude (it arrives on the card later). */
  ask: (card: Card, kind: AskKind, term: string) => Promise<string | null>;
  /** This card's questions waiting for Claude. */
  waiting: ClaudeQuestion[];
  cancelAsk: (id: string) => void;
  addDefinition: (cardId: string, d: Definition) => void;
  addExplanation: (cardId: string, text: string) => void;
  addPicture: (cardId: string, picture: Blob) => Promise<void>;
  openPicker: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const shown = useRef<HTMLDivElement>(null);
  // The same object until the text changes: React rewrites the HTML whenever it gets a new one,
  // and rewriting it wipes the user's selection (showing the toolbar is enough to cause that).
  const frontHtml = useMemo(() => ({ __html: preview(card.text) }), [card.text]);
  const frontArea = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const [tool, setTool] = useState<FloatingTool | null>(null);
  const [defining, setDefining] = useState("");
  const [explaining, setExplaining] = useState("");
  const [editingDef, setEditingDef] = useState<number | null>(null);
  const [addingPicture, setAddingPicture] = useState(false);
  /** A short message on the card: why Define or a paste didn't work. */
  const [note, setNote] = useState("");
  const definitions = card.definitions ?? [];
  const blankCount = blanks(card.text).length;
  const reviewCount = clozeNumbers(card.text).length;

  /** Where the toolbar goes for something at `rect`: just above it, kept inside the front panel. */
  function placeTool(rect: DOMRect): { left: number; top: number } {
    const area = frontArea.current!.getBoundingClientRect();
    const width = toolbar.current?.offsetWidth ?? 280;
    return {
      left: Math.max(0, Math.min(rect.left - area.left, area.width - width)),
      top: Math.max(0, rect.top - area.top - TOOLBAR_HEIGHT),
    };
  }

  // Show the toolbar while words on the front are selected; a click elsewhere puts it away.
  useEffect(() => {
    const onSelection = () => {
      const root = shown.current;
      const sel = window.getSelection();
      if (root && sel?.rangeCount && !sel.isCollapsed && root.contains(sel.anchorNode) && root.contains(sel.focusNode)) {
        setTool({ kind: "selection", ...placeTool(sel.getRangeAt(0).getBoundingClientRect()) });
      } else {
        setTool((t) => (t?.kind === "selection" ? null : t));
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (toolbar.current?.contains(t) || shown.current?.contains(t)) return;
      setTool(null);
    };
    document.addEventListener("selectionchange", onSelection);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("selectionchange", onSelection);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, []);

  // The toolbar's width depends on what it shows (a blank's numbers), so once it has drawn,
  // pull it back inside the front panel if it runs past the edge. One wider than the whole panel
  // stays at the left edge: moving it only when that changes its place keeps this from looping.
  useLayoutEffect(() => {
    const bar = toolbar.current;
    const area = frontArea.current;
    if (!tool || !bar || !area) return;
    const left = Math.max(0, tool.left - Math.max(0, tool.left + bar.offsetWidth - area.clientWidth));
    if (left !== tool.left) setTool({ ...tool, left });
  }, [tool, card.text]);

  /** Clicking a blank on the front offers to change its number, remove it or define it. */
  function onFrontClick(e: React.MouseEvent) {
    const span = (e.target as HTMLElement).closest<HTMLElement>("[data-blank]");
    if (!span || !window.getSelection()?.isCollapsed) return;
    setTool({ kind: "blank", blank: Number(span.dataset.blank), ...placeTool(span.getBoundingClientRect()) });
  }

  /**
   * The selection the toolbar acts on, as positions in the raw text: on the front if that is
   * where you selected, otherwise in the cloze source box.
   */
  function selection(): { start: number; end: number; inBox: boolean } | null {
    const root = shown.current;
    const sel = window.getSelection();
    if (root && sel?.rangeCount && document.activeElement !== box.current && root.contains(sel.anchorNode)) {
      const range = sel.getRangeAt(0);
      // Visible characters from the start of the front, not counting the little blank numbers.
      const upTo = (node: Node, offset: number) => {
        const r = document.createRange();
        r.setStart(root, 0);
        r.setEnd(node, offset);
        const part = r.cloneContents();
        part.querySelectorAll("sup").forEach((s) => s.remove());
        return part.textContent?.length ?? 0;
      };
      const start = root.contains(range.startContainer) ? upTo(range.startContainer, range.startOffset) : 0;
      const end = root.contains(range.endContainer) ? upTo(range.endContainer, range.endOffset) : upTo(root, root.childNodes.length);
      return { ...rawRange(card.text, start, end), inBox: false };
    }
    const el = box.current;
    return el ? { start: el.selectionStart, end: el.selectionEnd, inBox: true } : null;
  }

  /** The raw text of the n-th blank on the card, e.g. "{{c1::wet, gurgly voice}}". */
  function blankAt(n: number): { from: number; to: number } | null {
    const m = [...card.text.matchAll(/\{\{c\d+::.*?\}\}/g)][n];
    return m ? { from: m.index, to: m.index + m[0].length } : null;
  }

  // Apply an edit to the text. From the source box, put its cursor back; from the front, clear the selection.
  function applyEdit(edit: TextEdit | null, inBox: boolean) {
    if (!edit) return;
    update(card.id, { text: edit.text });
    setTool(null);
    if (!inBox) {
      window.getSelection()?.removeAllRanges();
      return;
    }
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(edit.selStart, edit.selEnd);
    });
  }

  const cloze = (mode: "same" | "new") => {
    const sel = selection();
    if (sel) applyEdit(addCloze(card.text, sel.start, sel.end, mode), sel.inBox);
  };
  const removeBlank = () => {
    const at = tool?.blank !== undefined ? blankAt(tool.blank) : null;
    if (at) applyEdit(removeCloze(card.text, at.from), false);
  };

  // The clicked blank's number: one already on the card hides it together with those blanks
  // (same review); New gives it a review of its own. The toolbar stays open to show the result.
  const clicked = tool?.kind === "blank" && tool.blank !== undefined ? blanks(card.text)[tool.blank] : undefined;
  const numbersOnCard = clozeNumbers(card.text);
  const aloneInItsNumber = !!clicked && blanks(card.text).filter((b) => b.num === clicked.num).length === 1;
  /** The lowest number not on the card, so a new number fills a gap left by an earlier change. */
  let freeNumber = 1;
  while (numbersOnCard.includes(freeNumber)) freeNumber++;
  const renumber = (num: number) => {
    if (tool?.blank !== undefined) update(card.id, { text: setBlankNumber(card.text, tool.blank, num) });
  };

  async function defineTerm(term: string) {
    setTool(null);
    window.getSelection()?.removeAllRanges();
    if (!term) return setNote("Highlight a word or phrase on the front first, then press Define.");
    if (definitions.some((d) => d.term.trim().toLowerCase() === term.toLowerCase()))
      return setNote(`"${term}" is already defined on this card.`);
    if (waiting.some((a) => a.kind === "define" && a.term.toLowerCase() === term.toLowerCase()))
      return setNote(`"${term}" is already waiting for Claude.`);
    setNote("");
    setDefining(term);
    let definition: string | null = "";
    try {
      definition = await ask(card, "define", term);
    } catch (e) {
      setNote(`Couldn't get a definition (${(e as Error).message}). Type your own in the box on the back.`);
    }
    setDefining("");
    if (definition !== null) addDefinition(card.id, { term, definition });
  }

  /** Explain: why the highlighted words are so, added to the Extra line. */
  async function explainTerm(term: string) {
    setTool(null);
    window.getSelection()?.removeAllRanges();
    if (!term) return setNote("Highlight a word or phrase on the front first, then press Explain.");
    if (waiting.some((a) => a.kind === "explain" && a.term.toLowerCase() === term.toLowerCase()))
      return setNote(`"${term}" is already waiting for Claude.`);
    setNote("");
    setExplaining(term);
    try {
      const explanation = await ask(card, "explain", term);
      if (explanation) addExplanation(card.id, explanation);
    } catch (e) {
      setNote(`Couldn't get an explanation (${(e as Error).message}). Type your own on the Extra line.`);
    }
    setExplaining("");
  }

  const selectedWords = () => {
    const sel = selection();
    return sel ? selectedTerm(card.text, sel.start, sel.end) : null;
  };
  const blankWords = () => {
    const at = tool?.blank !== undefined ? blankAt(tool.blank) : null;
    return at ? selectedTerm(card.text, at.from, at.to) : null;
  };
  const defineSelection = () => {
    const term = selectedWords();
    if (term !== null && !defining) void defineTerm(term);
  };
  const defineBlank = () => {
    const term = blankWords();
    if (term !== null && !defining) void defineTerm(term);
  };
  const explainSelection = () => {
    const term = selectedWords();
    if (term !== null && !explaining) void explainTerm(term);
  };
  const explainBlank = () => {
    const term = blankWords();
    if (term !== null && !explaining) void explainTerm(term);
  };

  // Anki's own shortcuts work in the source box, and on the front while words there are selected:
  // Ctrl+Shift+C = new number, Ctrl+Shift+Alt+C = same number, Ctrl+Shift+D = define.
  function onShortcut(e: KeyboardEvent | React.KeyboardEvent) {
    if (!e.ctrlKey || !e.shiftKey) return;
    const key = e.key.toLowerCase();
    if (key === "c") cloze(e.altKey ? "same" : "new");
    else if (key === "d" && !e.altKey) defineSelection();
    else return;
    e.preventDefault();
  }
  // The document listener below is added once; this keeps it calling the latest handler.
  const shortcut = useRef(onShortcut);
  useEffect(() => {
    shortcut.current = onShortcut;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const sel = window.getSelection();
      if (document.activeElement !== box.current && shown.current && sel && !sel.isCollapsed && shown.current.contains(sel.anchorNode))
        shortcut.current(e);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const setDefinitions = (list: Definition[]) => update(card.id, { definitions: list }, "definitions");
  const setImages = (list: CardImage[]) => update(card.id, { images: list });

  /** A definition row being edited: typed into, then closed with Done (an empty row is dropped). */
  function finishEditing(i: number) {
    const d = definitions[i];
    if (d && !d.term.trim() && !d.definition.trim()) setDefinitions(definitions.filter((_, j) => j !== i));
    setEditingDef(null);
  }

  // Pictures: the card's own slide always has a tile (ticked or not), then everything else.
  const ownListed = card.slide !== undefined && card.images.some((i) => i.slide === card.slide);
  const tiles: CardImage[] =
    isLecture && card.slide !== undefined && !ownListed
      ? [{ id: "own-slide", slide: card.slide, front: false, auto: true, off: true }, ...card.images]
      : card.images;
  function changeTile(img: CardImage, patch: Partial<CardImage>) {
    if (img.id === "own-slide") return setImages([...card.images, { ...ownSlide(img.slide!), off: false, ...patch } as CardImage]);
    setImages(card.images.map((x) => (x.id === img.id ? ({ ...x, ...patch } as CardImage) : x)));
  }
  const pictureSrc = (img: CardImage) =>
    img.file !== undefined ? backend.imageUrl(jobId, img.file) : backend.slideUrl(jobId, img.slide);
  const frontPictures = card.images.filter((i) => i.front && !i.off);

  async function takePictures(files: File[]) {
    const pictures = files.filter((f) => f.type.startsWith("image/"));
    if (!pictures.length) return;
    setNote("");
    setAddingPicture(true);
    try {
      for (const f of pictures) await addPicture(card.id, await pictureFromFile(f));
    } catch (e) {
      setNote(`Couldn't add that picture: ${(e as Error).message}`);
    }
    setAddingPicture(false);
  }

  // Ctrl+V of a copied picture, or a picture file dropped anywhere on the card. Pasting text is left alone.
  function onPaste(e: React.ClipboardEvent) {
    if (!canAddImages) return;
    const files = Array.from(e.clipboardData.files);
    if (files.some((f) => f.type.startsWith("image/"))) {
      e.preventDefault();
      void takePictures(files);
    }
  }
  function onDragOver(e: React.DragEvent) {
    if (canAddImages && e.dataTransfer.types.includes("Files")) e.preventDefault();
  }
  function onDrop(e: React.DragEvent) {
    if (!canAddImages) return;
    const files = Array.from(e.dataTransfer.files);
    if (files.length) {
      e.preventDefault();
      void takePictures(files);
    } else if (e.dataTransfer.types.includes("text/uri-list")) {
      e.preventDefault();
      setNote("Pictures dragged from a web page can't be added. Right-click it → Copy image, then click the card and press Ctrl+V.");
    }
  }

  return (
    <article
      className={`card ${card.include ? "" : "excluded"}`}
      onPaste={onPaste}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <div className="card-head">
        <label className="inline strong">
          <input type="checkbox" checked={card.include} onChange={(e) => update(card.id, { include: e.target.checked })} />{" "}
          Include
        </label>
        <span className="muted">
          {count(blankCount, "blank")} · {count(reviewCount, "review")}
        </span>
        {card.maybe && <span className="badge maybe">maybe · over the target</span>}
        {card.duplicateOf && (
          <span className="badge dup" title={card.duplicateOf}>
            already have this?
          </span>
        )}
        {card.fromKnowledge && <span className="badge knowledge">from the AI&apos;s knowledge: check it</span>}
        {card.imageCard?.answerShows && (
          <span className="badge warn" title="Words in the picture may give the answer away. Crop it, or untick the card.">
            answer may show in the picture: check it
          </span>
        )}
        {card.source && !card.fromKnowledge && <span className="badge source">{card.source}</span>}
        {card.warnings.map((w) => (
          <span key={w} className="badge warn">
            {w}
          </span>
        ))}
        <button
          className={`small-button push ${combining ? "on" : ""}`}
          aria-pressed={combining}
          title="Pick two or more cards on the same topic, then press Combine at the top"
          onClick={() => toggleCombine(card.id)}
        >
          {combining ? "Combining ✓" : "Combine…"}
        </button>
        <button className="small-button danger" onClick={() => remove(card.id)}>
          Delete
        </button>
      </div>

      <div className="card-sides">
        <div className="side front">
          <div className="side-label">Front</div>
          <div className="front-area" ref={frontArea}>
            {tool && (
              <div
                ref={toolbar}
                role="toolbar"
                aria-label={tool.kind === "selection" ? "Selected text" : "Blank"}
                className="float-bar"
                style={{ left: tool.left, top: tool.top }}
              >
                {tool.kind === "selection" ? (
                  <>
                    <ToolButton className="strong" title="Hide the selected words as a new blank (its own card) · Ctrl+Shift+C" onPress={() => cloze("new")}>
                      […] Blank
                    </ToolButton>
                    <ToolButton title="Hide them together with the last blank (same card) · Ctrl+Shift+Alt+C" onPress={() => cloze("same")}>
                      Same number
                    </ToolButton>
                    <span className="sep" aria-hidden="true" />
                    <ToolButton title="Define the selected term for the back · Ctrl+Shift+D" onPress={defineSelection}>
                      Define
                    </ToolButton>
                    <ToolButton title="Explain why this is so, on the Extra line" onPress={explainSelection}>
                      Explain
                    </ToolButton>
                  </>
                ) : (
                  <>
                    <span className="bar-label">Number</span>
                    {numbersOnCard.map((n) => (
                      <ToolButton
                        key={n}
                        className={n === clicked?.num ? "on" : undefined}
                        pressed={n === clicked?.num}
                        title={
                          n === clicked?.num
                            ? `This blank is number ${n}`
                            : `Hide it together with the number ${n} blanks (same review)`
                        }
                        onPress={() => renumber(n)}
                      >
                        {n}
                      </ToolButton>
                    ))}
                    <ToolButton
                      title={aloneInItsNumber ? "This blank already has a number of its own" : "Give it a new number (a review of its own)"}
                      disabled={aloneInItsNumber}
                      onPress={() => renumber(freeNumber)}
                    >
                      New
                    </ToolButton>
                    <span className="sep" aria-hidden="true" />
                    <ToolButton className="strong" title="Turn this blank back into plain text" onPress={removeBlank}>
                      Remove blank
                    </ToolButton>
                    <span className="sep" aria-hidden="true" />
                    <ToolButton title="Define this blank's answer for the back" onPress={defineBlank}>
                      Define
                    </ToolButton>
                    <ToolButton title="Explain why this answer is so, on the Extra line" onPress={explainBlank}>
                      Explain
                    </ToolButton>
                  </>
                )}
              </div>
            )}
            {frontPictures.length > 0 && (
              <div className="front-pics">
                {frontPictures.map((img) => (
                  // eslint-disable-next-line @next/next/no-img-element -- local card picture
                  <img key={img.id} src={pictureSrc(img)} alt="" />
                ))}
              </div>
            )}
            <div ref={shown} className="front-text" onClick={onFrontClick} dangerouslySetInnerHTML={frontHtml} />
          </div>
          <p className="muted">Highlight words to blank, define or explain them. Click a blank to change or remove it.</p>
          {card.duplicateOf && <p className="muted">Existing card: {card.duplicateOf}</p>}
          {note && <p className="note">{note}</p>}
          <details className="source">
            <summary>Edit cloze source</summary>
            <textarea
              ref={box}
              value={card.text}
              rows={3}
              aria-label="Cloze source"
              onKeyDown={onShortcut}
              onChange={(e) => update(card.id, { text: e.target.value }, "text")}
            />
          </details>
        </div>

        <div className="side back">
          <div className="side-label">Back</div>
          <label className="field">
            Extra
            <input
              placeholder="Optional line shown under the answer"
              value={card.why ?? ""}
              onChange={(e) => update(card.id, { why: e.target.value || undefined }, "why")}
            />
          </label>
          {explaining && <p className="muted">Explaining “{explaining}”…</p>}
          {waiting.map((a) => (
            <p className="muted waiting" key={a.id}>
              <span>
                Waiting for Claude to {a.kind} “{a.term}”
              </span>
              <button className="icon" aria-label={`Don't ask about ${a.term}`} title="Don't ask about this" onClick={() => cancelAsk(a.id)}>
                ✕
              </button>
            </p>
          ))}

          {(definitions.length > 0 || defining) && (
            <div className="back-group">
              <div className="group-label">Definitions</div>
              {definitions.map((d, i) =>
                editingDef === i || !d.definition.trim() ? (
                  <div className="def editing" key={i}>
                    <input
                      className="term"
                      aria-label="Term"
                      value={d.term}
                      placeholder="Term"
                      autoFocus={!d.term}
                      onChange={(e) => setDefinitions(definitions.map((x, j) => (j === i ? { ...x, term: e.target.value } : x)))}
                    />
                    <input
                      aria-label={`Definition of ${d.term || "the term"}`}
                      value={d.definition}
                      placeholder="Definition (≤15 words)"
                      autoFocus={!!d.term}
                      onChange={(e) =>
                        setDefinitions(definitions.map((x, j) => (j === i ? { ...x, definition: e.target.value } : x)))
                      }
                      onKeyDown={(e) => e.key === "Enter" && finishEditing(i)}
                    />
                    <button className="small-button" onClick={() => finishEditing(i)}>
                      Done
                    </button>
                  </div>
                ) : (
                  <div className="def" key={i}>
                    <p>
                      <b>{d.term}</b>: {d.definition}
                    </p>
                    <button className="icon" aria-label={`Edit definition of ${d.term}`} onClick={() => setEditingDef(i)}>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 20h9" />
                        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                      </svg>
                    </button>
                    <button
                      className="icon danger"
                      aria-label={`Remove definition of ${d.term}`}
                      onClick={() => setDefinitions(definitions.filter((_, j) => j !== i))}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                        <path d="M18 6 6 18" />
                        <path d="m6 6 12 12" />
                      </svg>
                    </button>
                  </div>
                ),
              )}
              {defining && <p className="muted">Defining &ldquo;{defining}&rdquo;…</p>}
            </div>
          )}

          {(tiles.length > 0 || canAddImages) && (
            <div className="back-group">
              <div className="group-label">Pictures</div>
              <div className="pics">
                {tiles.map((img) => (
                  <figure key={img.id} className={`pic ${img.off ? "off" : ""}`}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- local card picture */}
                    <img src={pictureSrc(img)} alt={img.slide !== undefined ? `Slide ${img.slide + 1}` : "Card picture"} />
                    <figcaption>
                      <label className="inline">
                        <input type="checkbox" checked={!img.off} onChange={(e) => changeTile(img, { off: !e.target.checked })} />{" "}
                        {img.front ? "On front" : "On back"}
                      </label>
                      <button
                        className="link"
                        aria-label={img.front ? "Show on the back instead" : "Show on the front instead"}
                        onClick={() => changeTile(img, { front: !img.front })}
                      >
                        {img.front ? "Move to back" : "Move to front"}
                      </button>
                    </figcaption>
                  </figure>
                ))}
                {canAddImages && isLecture && (
                  <button className="add-pic" onClick={openPicker} disabled={addingPicture}>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      <path d="M12 5v14" />
                      <path d="M5 12h14" />
                    </svg>
                    {addingPicture ? "Adding picture…" : "Crop slide"}
                    <span>or paste / drop a picture</span>
                  </button>
                )}
                {canAddImages && !isLecture && (
                  <p className="add-pic hint">{addingPicture ? "Adding picture…" : "Paste or drop a picture on this card"}</p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

/**
 * "Crop slide": pick a slide (the card's own first), then drag a box over the part
 * you want, or take the whole slide.
 */
function ImagePicker({
  jobId,
  slideCount,
  start,
  onWhole,
  onCrop,
  onClose,
}: {
  jobId: string;
  slideCount: number;
  start: number;
  onWhole: (slide: number) => void;
  onCrop: (picture: Blob) => Promise<void>;
  onClose: () => void;
}) {
  const [slide, setSlide] = useState(start);
  /** The dragged box, as fractions (0–1) of the slide picture. */
  const [area, setArea] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const img = useRef<HTMLImageElement>(null);
  const dragFrom = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const go = (n: number) => {
    setSlide(Math.min(Math.max(n, 0), slideCount - 1));
    setArea(null);
  };

  const at = (e: React.PointerEvent) => {
    const r = img.current!.getBoundingClientRect();
    const clamp = (v: number) => Math.min(Math.max(v, 0), 1);
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
  };
  function onPointerDown(e: React.PointerEvent) {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragFrom.current = at(e);
    setArea(null);
  }
  function onPointerMove(e: React.PointerEvent) {
    const from = dragFrom.current;
    if (!from) return;
    const to = at(e);
    setArea({ x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), w: Math.abs(to.x - from.x), h: Math.abs(to.y - from.y) });
  }
  const onPointerUp = () => {
    dragFrom.current = null;
  };

  // A click without a real drag leaves a tiny box: not worth a picture.
  const usable = !!area && area.w > 0.02 && area.h > 0.02;

  async function addCrop() {
    if (!usable || !img.current) return;
    setSaving(true);
    setProblem("");
    try {
      await onCrop(await cropSlide(img.current, area!));
    } catch (e) {
      setProblem((e as Error).message);
      setSaving(false);
    }
  }

  return (
    <div className="picker-backdrop" onClick={onClose}>
      <div className="picker" onClick={(e) => e.stopPropagation()}>
        <div className="picker-top">
          <button className="link" disabled={slide === 0} onClick={() => go(slide - 1)}>
            ‹ Previous
          </button>
          <select value={slide} onChange={(e) => go(Number(e.target.value))}>
            {Array.from({ length: slideCount }, (_, i) => (
              <option key={i} value={i}>
                Slide {i + 1}
                {i === start ? " (this card's)" : ""}
              </option>
            ))}
          </select>
          <button className="link" disabled={slide === slideCount - 1} onClick={() => go(slide + 1)}>
            Next ›
          </button>
          <span className="muted">Drag a box over the part you want.</span>
          <button className="link push" onClick={onClose}>
            Cancel
          </button>
        </div>
        <div className="crop" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
          {/* eslint-disable-next-line @next/next/no-img-element -- local slide render, drawn onto a canvas when cropped */}
          <img ref={img} src={backend.slideUrl(jobId, slide)} alt={`Slide ${slide + 1}`} draggable={false} />
          {area && (
            <div
              className="crop-box"
              style={{ left: `${area.x * 100}%`, top: `${area.y * 100}%`, width: `${area.w * 100}%`, height: `${area.h * 100}%` }}
            />
          )}
        </div>
        <div className="picker-bottom">
          {problem && <span className="note">{problem}</span>}
          <button className="tool" disabled={saving} onClick={() => onWhole(slide)}>
            Add whole slide
          </button>
          <button className="primary" disabled={!usable || saving} onClick={addCrop}>
            {saving ? "Adding…" : "Add selected area"}
          </button>
        </div>
      </div>
    </div>
  );
}

const plural = (n: number, word: string) => (n ? `${n} ${word}${n === 1 ? "" : "s"}` : "");

/** "1 blank", "2 reviews". */
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;



/** onMouseDown + preventDefault keeps the selected words selected when the button is clicked. */
function ToolButton({
  title,
  onPress,
  className,
  pressed,
  disabled,
  children,
}: {
  title: string;
  onPress: () => void;
  className?: string;
  /** For a choice among several (a blank's number): this one is the current choice. */
  pressed?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      className={className}
      title={title}
      aria-pressed={pressed}
      disabled={disabled}
      onMouseDown={(e) => {
        e.preventDefault();
        if (!disabled) onPress();
      }}
    >
      {children}
    </button>
  );
}
