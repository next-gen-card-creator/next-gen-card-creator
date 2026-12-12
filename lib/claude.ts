// A Claude run: a lecture's cards written in Claude Desktop instead of through a Gemini key
// (.scratch/claude-desktop/PLAN.md), and the Questions for Claude asked on its cards afterwards.
//
// Card Creator's page and the Next-gen Card Creator extension in Claude Desktop (mcp/server.ts)
// never talk directly: they share files in the lecture's folder, and this module is the only code
// that reads or writes them. Each file has one writer:
//   the page writes       jobs/<id>/claude-request.json   what to write cards for (a new run)
//                         jobs/<id>/claude-asks.json      the Questions for Claude still waiting
//   the extension writes  jobs/<id>/claude.json           how far the run has got, and its cards
//                         jobs/<id>/claude-session.json   its own place in the run, to carry on after a restart
//                         jobs/<id>/claude-answers.json   its answers, by question id (only ever added to)

import type { DraftCard, LectureType } from "./rules";

/** The lecture's folder as text files: the add-on's store for the page, a disk store for the extension. */
export type ClaudeFiles = {
  read(key: string): Promise<string | null>;
  write(key: string, text: string): Promise<void>;
};

const requestKey = (jobId: string) => `jobs/${jobId}/claude-request.json`;
const statusKey = (jobId: string) => `jobs/${jobId}/claude.json`;
const sessionKey = (jobId: string) => `jobs/${jobId}/claude-session.json`;
const questionsKey = (jobId: string) => `jobs/${jobId}/claude-asks.json`;
const answersKey = (jobId: string) => `jobs/${jobId}/claude-answers.json`;

async function readJson<T>(files: ClaudeFiles, key: string, empty: T): Promise<T> {
  const text = await files.read(key);
  return text ? (JSON.parse(text) as T) : empty;
}

/** What Card Creator asks for: the settings the Gemini path would use. */
export type ClaudeRequest = {
  /** New for every press of the button, so an old status is never mistaken for this one. */
  requestId: string;
  type: LectureType;
  /** The student's own cards as style examples (lib/rules.ts styleExamplesBlock), from the open collection. */
  styleExamples: string;
  requestedAt: string;
  /** A question set (lecture mode "csbl"): its reading material, gathered by the page as for Gemini. */
  readings?: QuestionSetReading[];
};

/** One reading of a question set as Claude is given it: only those that could be opened. */
export type QuestionSetReading = { title: string; url: string; text: string; truncated?: boolean };

/** How far Claude has got, written by the extension after every step. */
export type ClaudeStatus = {
  requestId: string;
  state: "working" | "done" | "failed";
  slideCount: number;
  slidesSeen: number;
  cardsSoFar: number;
  /** When finished: the lecture's cards as lib/lecture-run.ts lectureCards() makes them, and its key points. */
  cards?: DraftCard[];
  keyPoints?: string[];
  /** Which Claude model wrote them, as Claude says. */
  model?: string;
  error?: string;
  updatedAt: string;
};

/** Define: what the words mean, for the definitions on the back. Explain: why they're so, for the Extra line. */
export type AskKind = "define" | "explain";

/** A Question for Claude: a Define or Explain asked on a card, waiting for Claude Desktop to answer. */
export type ClaudeQuestion = {
  id: string;
  kind: AskKind;
  cardId: string;
  /** The words the student highlighted. */
  term: string;
  /** The card's text and its Extra line, as context. */
  card: string;
  extra?: string;
  slide?: number;
  question?: string;
};

/** `term`: the whole term, when the highlight stopped partway through it (a definition is labelled with it). */
export type ClaudeAnswer = { id: string; text: string; term?: string };

/** Claude Desktop's link for a new chat with the message filled in (it never sends it by itself). */
const claudeLink = (message: string) => `claude://claude.ai/new?q=${encodeURIComponent(message)}`;

// The messages Claude Desktop opens with; the student only presses Enter. The extension holds the real instructions.
export const runMessage = (lectureName: string, jobId: string, questionSet = false) =>
  `Make Anki cards for my ${questionSet ? "question set" : "lecture"} "${lectureName}" with Next-gen Card Creator (lecture ${jobId}).`;
const questionsMessage = (lectureName: string, jobId: string) =>
  `Answer my Card Creator questions for "${lectureName}" (lecture ${jobId}).`;

// The page's side ------------------------------------------------------------------------------

/** What the page needs from Claude Desktop: the add-on's backend has it; the website doesn't. */
export type ClaudeDesktop = {
  files: ClaudeFiles;
  /** Opens a claude:// link; false if Claude Desktop couldn't be opened. */
  open(link: string): Promise<boolean>;
  /** The student's own cards as style examples for a new run (lib/rules.ts styleExamplesBlock). */
  styleExamples(): Promise<string>;
  /** The duplicate check against the collection, for the finished cards. */
  checkCards(cards: DraftCard[]): Promise<DraftCard[]>;
  /** A question set's reading material, opened as for Gemini (lib/service.ts questionSetReadings). */
  questionSetReadings(
    jobId: string,
  ): Promise<{ ok: boolean; url: string; title: string; text: string; truncated: boolean; problem?: string; uploaded?: boolean; file?: boolean }[]>;
};

type Lecture = { id: string; name: string };

/**
 * Starts a Claude run: leaves the request with the lecture and opens Claude on the message.
 * Waiting Questions for Claude are dropped, since the cards they were asked on are being replaced.
 */
export async function startRun(claude: ClaudeDesktop, lecture: Lecture, type: LectureType, readings?: QuestionSetReading[]) {
  const request: ClaudeRequest = {
    requestId: crypto.randomUUID(),
    type,
    styleExamples: await claude.styleExamples(),
    requestedAt: new Date().toISOString(),
    ...(readings && { readings }),
  };
  await claude.files.write(questionsKey(lecture.id), "[]");
  await claude.files.write(requestKey(lecture.id), JSON.stringify(request));
  const opened = await claude.open(claudeLink(runMessage(lecture.name, lecture.id, !!readings))).catch(() => false);
  return { requestId: request.requestId, opened };
}

/** The latest run's status, or null if Claude has never reported on this lecture. */
export const runStatus = (files: ClaudeFiles, jobId: string) => readJson<ClaudeStatus | null>(files, statusKey(jobId), null);

export type RunEvents = {
  progress(status: ClaudeStatus): void;
  /** The finished cards, already checked against the collection for duplicates. */
  done(cards: DraftCard[], status: ClaudeStatus): void;
  failed(error: string): void;
};

/**
 * Follows the run `requestId` until it is done or fails, every `everyMs`; a status left by an
 * earlier run is ignored. Returns a function that stops following.
 */
export function followRun(claude: ClaudeDesktop, jobId: string, requestId: string, on: RunEvents, everyMs = 1500): () => void {
  let stopped = false;
  const check = async () => {
    const status = await runStatus(claude.files, jobId).catch(() => null);
    if (stopped || status?.requestId !== requestId) return;
    if (status.state === "done" && status.cards) {
      stop();
      on.done(await claude.checkCards(status.cards), status);
    } else if (status.state === "failed") {
      stop();
      on.failed(status.error ?? "something went wrong");
    } else on.progress(status);
  };
  const timer = setInterval(check, everyMs);
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  void check();
  return stop;
}

export const savedQuestions = (files: ClaudeFiles, jobId: string) => readJson<ClaudeQuestion[]>(files, questionsKey(jobId), []);

export const saveQuestions = (files: ClaudeFiles, jobId: string, questions: ClaudeQuestion[]) =>
  files.write(questionsKey(jobId), JSON.stringify(questions));

/** Opens Claude Desktop on "answer my questions"; false if it couldn't be opened. */
export const askQuestions = (claude: ClaudeDesktop, lecture: Lecture) =>
  claude.open(claudeLink(questionsMessage(lecture.name, lecture.id))).catch(() => false);

export type Answered = { question: ClaudeQuestion; answer: ClaudeAnswer };

/**
 * Watches for Claude's answers to the questions `waiting()` gives, every `everyMs`, and hands over
 * the ones that have come. The page takes answered questions off its list, so each comes once.
 */
export function followAnswers(
  files: ClaudeFiles,
  jobId: string,
  waiting: () => ClaudeQuestion[],
  onAnswers: (got: Answered[]) => void,
  everyMs = 2000,
): () => void {
  let stopped = false;
  const check = async () => {
    const answers = await readJson<ClaudeAnswer[]>(files, answersKey(jobId), []).catch(() => []);
    const pending = new Map(waiting().map((q) => [q.id, q]));
    const got = answers.filter((a) => pending.has(a.id) && a.text.trim()).map((answer) => ({ question: pending.get(answer.id)!, answer }));
    if (!stopped && got.length) onAnswers(got);
  };
  const timer = setInterval(check, everyMs);
  void check();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

// The extension's side --------------------------------------------------------------------------

/** What every saved session holds; the extension adds its own place in the run. */
export type SessionBase = { request: ClaudeRequest; done?: boolean };

export const loadSession = <S extends SessionBase>(files: ClaudeFiles, jobId: string) =>
  readJson<S | null>(files, sessionKey(jobId), null);

export const saveSession = (files: ClaudeFiles, jobId: string, session: SessionBase) =>
  files.write(sessionKey(jobId), JSON.stringify(session));

/** Tells the page how far the run has got (the only writer of the status). */
export const writeStatus = (files: ClaudeFiles, jobId: string, status: Omit<ClaudeStatus, "updatedAt">) =>
  files.write(statusKey(jobId), JSON.stringify({ ...status, updatedAt: new Date().toISOString() } satisfies ClaudeStatus));

/** Questions for Claude that have no answer yet. */
export async function unanswered(files: ClaudeFiles, jobId: string): Promise<ClaudeQuestion[]> {
  const questions = await savedQuestions(files, jobId);
  const answered = new Set((await readJson<ClaudeAnswer[]>(files, answersKey(jobId), [])).map((a) => a.id));
  return questions.filter((q) => !answered.has(q.id));
}

/** Keeps Claude's answers to questions still waiting (others were cancelled meanwhile); returns how many were kept. */
export async function saveAnswers(files: ClaudeFiles, jobId: string, answers: ClaudeAnswer[]): Promise<number> {
  const waiting = new Set((await unanswered(files, jobId)).map((q) => q.id));
  const fresh = answers.filter((a) => waiting.has(a.id) && a.text.trim());
  if (fresh.length) {
    const saved = await readJson<ClaudeAnswer[]>(files, answersKey(jobId), []);
    const tidy = fresh.map((a) => ({ id: a.id, text: a.text.trim(), ...(a.term?.trim() ? { term: a.term.trim() } : {}) }));
    await files.write(answersKey(jobId), JSON.stringify([...saved, ...tidy]));
  }
  return fresh.length;
}

export type Work<S extends SessionBase> =
  /** Answer these (none: tell the student nothing is waiting); `saved` answers just came in. */
  | { kind: "questions"; questions: ClaudeQuestion[]; saved: number }
  /** Write cards for this request: carry on with `session`, or start afresh when it's null. */
  | { kind: "cards"; request: ClaudeRequest; session: S | null };

/**
 * What the extension should do for a lecture, after keeping any `answers` Claude just sent.
 * Questions only exist once a lecture's cards do, so waiting questions (or answers coming in) mean
 * the student is reviewing, never that a run is wanted; so does a request whose run is done.
 */
export async function nextWork<S extends SessionBase>(
  files: ClaudeFiles,
  jobId: string,
  answers: ClaudeAnswer[],
  session: S | null,
): Promise<Work<S>> {
  const saved = answers.length ? await saveAnswers(files, jobId, answers) : 0;
  const request = await readJson<ClaudeRequest | null>(files, requestKey(jobId), null);
  const questions = await unanswered(files, jobId);
  const same = !!request && session?.request.requestId === request.requestId;
  if (!request || questions.length || saved || (same && session?.done)) return { kind: "questions", questions, saved };
  return { kind: "cards", request, session: same ? session : null };
}
