// A Claude run end to end through lib/claude.ts: the page's side and the extension's side sharing
// one lecture folder (an in-memory store), with no Claude.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  askQuestions,
  followAnswers,
  followRun,
  nextWork,
  runStatus,
  saveAnswers,
  savedQuestions,
  saveQuestions,
  saveSession,
  loadSession,
  startRun,
  writeStatus,
  type Answered,
  type ClaudeDesktop,
  type ClaudeQuestion,
  type ClaudeStatus,
  type SessionBase,
} from "./claude";
import type { DraftCard } from "./rules";
import { getText, putFile, setStore } from "./store";
import { memoryStore } from "./store-memory";

const lecture = { id: "6433ee14-7fc3-437d-ac32-3943806ce264", name: "Acute coronary syndromes" };
const files = { read: getText, write: putFile };

let opened: string[];
const claude: ClaudeDesktop = {
  files,
  open: async (link) => (opened.push(decodeURIComponent(link)), true),
  styleExamples: async () => "STYLE",
  checkCards: async (cards) => cards.map((c) => ({ ...c, duplicateOf: c.text.includes("old") ? "an older card" : undefined })),
  questionSetReadings: async () => [],
};

const card = (text: string): DraftCard => ({ id: crypto.randomUUID(), slide: 0, text, images: [], priority: 2, warnings: [] });
const question = (id: string, cardId = "card-1"): ClaudeQuestion => ({ id, kind: "define", cardId, term: "troponin", card: "{{c1::Troponin}} rises" });
const status = (requestId: string, more: Partial<ClaudeStatus> = {}) =>
  writeStatus(files, lecture.id, { requestId, state: "working", slideCount: 30, slidesSeen: 8, cardsSoFar: 12, ...more });

/** Lets the module's checks run: they read files, then hand over what they found. */
const tick = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  setStore(memoryStore());
  opened = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("the page's side", () => {
  it("starts a run: leaves the request, opens Claude on the message, drops waiting questions", async () => {
    await saveQuestions(files, lecture.id, [question("q1")]);
    const run = await startRun(claude, lecture, "clinical");
    expect(run.opened).toBe(true);
    expect(opened).toEqual([`claude://claude.ai/new?q=Make Anki cards for my lecture "Acute coronary syndromes" with Next-gen Card Creator (lecture ${lecture.id}).`]);
    expect(await savedQuestions(files, lecture.id)).toEqual([]);
    const work = await nextWork(files, lecture.id, [], null);
    expect(work).toMatchObject({ kind: "cards", session: null, request: { requestId: run.requestId, type: "clinical", styleExamples: "STYLE" } });
  });

  it("follows only its own run, and hands over the finished cards checked for duplicates", async () => {
    const { requestId } = await startRun(claude, lecture, "clinical");
    await status("an-older-run", { state: "done", cards: [card("stale")] });
    const seen: string[] = [];
    let finished: DraftCard[] = [];
    const stop = followRun(claude, lecture.id, requestId, {
      progress: (s) => seen.push(`${s.slidesSeen}/${s.slideCount}`),
      done: (cards) => (finished = cards),
      failed: () => seen.push("failed"),
    });
    await tick(1500);
    expect(seen).toEqual([]);

    await status(requestId);
    await tick(1500);
    expect(seen).toEqual(["8/30"]);

    await status(requestId, { state: "done", cards: [card("new fact"), card("old fact")] });
    await tick(1500);
    expect(finished.map((c) => c.duplicateOf)).toEqual([undefined, "an older card"]);
    await tick(5000);
    expect(seen).toEqual(["8/30"]); // stopped once done
    stop();
  });

  it("hears when a step failed", async () => {
    const { requestId } = await startRun(claude, lecture, "clinical");
    await status(requestId, { state: "failed", error: "Slide not found" });
    const failed = vi.fn();
    followRun(claude, lecture.id, requestId, { progress: vi.fn(), done: vi.fn(), failed });
    await tick(0);
    expect(failed).toHaveBeenCalledWith("Slide not found");
  });

  it("finds a run still going after the window was closed", async () => {
    const { requestId } = await startRun(claude, lecture, "clinical");
    expect(await runStatus(files, lecture.id)).toBeNull();
    await status(requestId);
    expect(await runStatus(files, lecture.id)).toMatchObject({ requestId, state: "working" });
  });

  it("gets each answer once, for questions still waiting", async () => {
    let waiting = [question("q1"), question("q2", "card-2")];
    await saveQuestions(files, lecture.id, waiting);
    expect(await askQuestions(claude, lecture)).toBe(true);
    expect(opened[0]).toContain('Answer my Card Creator questions for "Acute coronary syndromes"');

    const got: Answered[][] = [];
    const stop = followAnswers(files, lecture.id, () => waiting, (answers) => {
      got.push(answers);
      const done = new Set(answers.map((a) => a.answer.id));
      waiting = waiting.filter((q) => !done.has(q.id)); // as the page does
    });
    await saveAnswers(files, lecture.id, [{ id: "q2", text: " A heart muscle protein. " }]);
    await tick(2000);
    await tick(2000);
    expect(got).toHaveLength(1);
    expect(got[0][0]).toMatchObject({ question: { id: "q2", cardId: "card-2" }, answer: { text: "A heart muscle protein." } });
    stop();
  });
});

describe("the extension's side", () => {
  it("answers questions rather than writing cards while any wait", async () => {
    await startRun(claude, lecture, "clinical");
    await saveQuestions(files, lecture.id, [question("q1")]);
    expect(await nextWork(files, lecture.id, [], null)).toMatchObject({ kind: "questions", saved: 0, questions: [{ id: "q1" }] });
  });

  it("keeps answers only for questions still waiting", async () => {
    await saveQuestions(files, lecture.id, [question("q1")]);
    const work = await nextWork(files, lecture.id, [{ id: "q1", text: "yes" }, { id: "cancelled", text: "no" }, { id: "q1", text: "  " }], null);
    expect(work).toMatchObject({ kind: "questions", saved: 1, questions: [] });
    expect(await saveAnswers(files, lecture.id, [{ id: "q1", text: "again" }])).toBe(0);
  });

  it("carries on a run, starts afresh for a new one, and stops once it's done", async () => {
    const first = await startRun(claude, lecture, "clinical");
    type Session = SessionBase & { next: number };
    const session: Session = { request: (await nextWork<Session>(files, lecture.id, [], null) as { request: Session["request"] }).request, next: 8 };
    await saveSession(files, lecture.id, session);
    const saved = await loadSession<Session>(files, lecture.id);
    expect(await nextWork(files, lecture.id, [], saved)).toMatchObject({ kind: "cards", session: { next: 8 } });

    await saveSession(files, lecture.id, { ...session, done: true });
    expect(await nextWork(files, lecture.id, [], { ...session, done: true })).toMatchObject({ kind: "questions", questions: [] });

    const second = await startRun(claude, lecture, "medical-science");
    expect(second.requestId).not.toBe(first.requestId);
    expect(await nextWork(files, lecture.id, [], { ...session, done: true })).toMatchObject({ kind: "cards", session: null });
  });

  it("has nothing to do for a lecture nobody asked about", async () => {
    expect(await nextWork(files, lecture.id, [], null)).toEqual({ kind: "questions", questions: [], saved: 0 });
  });
});
