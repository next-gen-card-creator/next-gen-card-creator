// The Next-gen Card Creator extension for Claude Desktop (.scratch/claude-desktop/PLAN.md): a local
// MCP server through which Claude writes the cards for a lecture uploaded in Card Creator, with the
// same rulebook, target, slide pictures and card checks as the Gemini path (lib/generate.ts).
// Card Creator asks through jobs/<id>/claude-request.json and watches jobs/<id>/claude.json (lib/claude.ts).
// It also answers the Define / Explain questions the student asks about the cards afterwards
// (jobs/<id>/claude-asks.json in, jobs/<id>/claude-answers.json out).
// It has a single tool, next_step, which takes the cards for the slides just shown and answers with the
// next ones, or takes answers to the questions: Claude Desktop asks the student's permission per tool, so
// one tool means one "Always allow".
//
// It finds Card Creator's lectures through the pointer file the add-on writes when Anki starts
// (addon/__init__.py write_pointer), or NGCC_USER_FILES.
// Shipped as a Claude Desktop extension (scripts/build-mcpb.mjs bundles it into the add-on's
// claude/next-gen-card-creator.mcpb, which the setup steps install). While developing, it can run
// from the repo instead (Claude Desktop: Settings > Developer > Edit Config, with absolute paths):
//   "next-gen-card-creator": { "command": "node", "args": ["<repo>/node_modules/tsx/dist/cli.mjs", "<repo>/mcp/server.ts"] }
// Optional env: NGCC_MCP_WIDTH (slide picture width, default 800), NGCC_MCP_QUALITY (JPEG, default 60),
//   NGCC_MCP_BUDGET (base64 characters of pictures per get_slides answer, default 120000),
//   NGCC_MCP_BENCH=1 (also save each lecture as a speed-test run under bench/runs, for scripts/score.ts).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { LectureCards, DEFINE_SYSTEM, EXPLAIN_SYSTEM, IMAGE_CARDS, toPriority, type ImageCardIdea } from "../lib/generate";
import { loadSession, nextWork, saveSession, writeStatus, type ClaudeFiles, type ClaudeQuestion, type ClaudeRequest, type ClaudeStatus } from "../lib/claude";
import { plainText } from "../lib/cloze";
import { ownSlide } from "../lib/extras";
import { makeImageCards } from "../lib/image-cards";
import { allSlidesText, getJob, slidePng, type Job } from "../lib/jobs";
import { contentSlides, lectureCards } from "../lib/lecture-run";
import { shrinkPicture } from "../lib/pdf";
import { pointerFolder } from "../lib/pointer";
import { RULEBOOK, applyTarget, cardTarget, checkCard, targetGuidance, type DraftCard } from "../lib/rules";
import { flagRepeats } from "../lib/dedupe";
import { getText, putFile, setStore } from "../lib/store";
import { diskStore } from "../lib/store-disk";

// stdout carries the protocol: anything the lib code logs goes to stderr instead.
console.log = (...args: unknown[]) => console.error(...args);

const root = path.resolve(import.meta.dirname, "..");

/** Where Card Creator keeps its lectures: the add-on's user_files folder, as the add-on last reported it. */
function userFiles(): string {
  if (process.env.NGCC_USER_FILES) return process.env.NGCC_USER_FILES;
  const pointer = path.join(pointerFolder(process.platform, process.env, os.homedir()), "anki.json");
  if (!existsSync(pointer)) throw new Error("Card Creator hasn't been opened in Anki yet. Open Anki, then try again.");
  return (JSON.parse(readFileSync(pointer, "utf8")) as { userFiles: string }).userFiles;
}
// Card Creator's folder ("jobs/<id>/..." under it), looked up again for every file: Anki can
// switch profiles while Claude Desktop stays open. The store is only picked on first use, so
// setting it after the imports is in time.
setStore(diskStore(userFiles));
type CardsIn = z.infer<typeof LectureCards>;

const WIDTH = Number(process.env.NGCC_MCP_WIDTH ?? 800);
const QUALITY = Number(process.env.NGCC_MCP_QUALITY ?? 60);
const BUDGET = Number(process.env.NGCC_MCP_BUDGET ?? 120_000);

/** One lecture Claude is working on, kept with the lecture so a restarted server carries on. */
type Session = {
  request: ClaudeRequest;
  startedAt: number;
  steps: { tool: string; atMs: number; detail: string }[];
  slidesSeen: number[];
  /** The first slide (0-based) the next answer brings. */
  next: number;
  keyPoints: string[];
  cards: DraftCard[];
  ideas: ImageCardIdea[];
  /** Which Claude model is writing, as Claude says. */
  model?: string;
  done?: boolean;
};
const sessions = new Map<string, Session>();
/** The lecture's folder, for the Claude run files (lib/claude.ts). */
const files: ClaudeFiles = { read: getText, write: putFile };

async function savedSession(jobId: string): Promise<Session | null> {
  let s = sessions.get(jobId);
  if (!s) {
    const saved = await loadSession<Session>(files, jobId);
    if (!saved) return null;
    s = { ...saved, next: saved.next ?? 0 };
    sessions.set(jobId, s);
  }
  return s;
}

/** The run's status as Card Creator shows it. */
async function status(jobId: string, s: Session, state: ClaudeStatus["state"], more?: Partial<ClaudeStatus>) {
  const job = await getJob(jobId);
  await writeStatus(files, jobId, {
    requestId: s.request.requestId,
    state,
    slideCount: job.slides.length,
    slidesSeen: s.slidesSeen.length,
    cardsSoFar: s.cards.length,
    ...more,
  });
}

/** Saves the session and tells Card Creator how far Claude has got. */
async function step(jobId: string, s: Session, tool: string, detail: string, done?: Partial<ClaudeStatus>) {
  s.steps.push({ tool, atMs: Date.now() - s.startedAt, detail });
  await saveSession(files, jobId, s);
  await status(jobId, s, done?.state ?? "working", done);
}

const text = (t: string) => ({ type: "text" as const, text: t });
/** [left, top, right, bottom] fractions as the [ymin, xmin, ymax, xmax] 0–1000 boxes Claude writes. */
const toThousandths = ([l, t, r, b]: number[]) => [t, l, b, r].map((v) => Math.round(v * 1000));
/** The pictures cut out of a slide, for choosing image card boxes. */
const picturesOf = (slide: { pictures?: { box: number[]; labels?: string[] }[] }) =>
  (slide.pictures ?? [])
    .map((p, i) => `picture ${i + 1} at [${toThousandths(p.box).join(", ")}]${p.labels?.length ? ` (labels over it: ${p.labels.join("; ")})` : ""}`)
    .join(" · ");

const server = new McpServer({ name: "next-gen-card-creator", version: "0.0.2" });
const lectureId = z.string().describe('The lecture id from the message, e.g. "6433ee14-7fc3-437d-ac32-3943806ce264"');

/** What Claude needs before the first slides: the workflow, the rules and every slide's text. */
function briefing(job: Job, request: ClaudeRequest): string {
  const pictures = job.slides
    .filter((x) => x.pictures?.length)
    .map((x) => `Slide ${x.index + 1}: ${picturesOf(x)}`)
    .join("\n");
  return `Lecture: ${job.name} · ${job.slides.length} slides · card target about ${cardTarget(request.type, contentSlides(job.slides))} (image cards come on top)

WORKFLOW
1. This answer ends with the first slide pictures.
2. Write the cards for THOSE slides only and call next_step with them (empty lists if no slide is worth a card), plus 3 to 5 key points of what they teach. Each answer brings the next slides.
3. An answer may send cards back with the rules they break: fix them and put just the fixed ones in your next call, with the next slides' cards.
4. When every slide is done and nothing is left to fix, the answer says the cards went to Card Creator.
Give your model name (e.g. "Claude Sonnet 5.5") as model on every call.
Work straight through without stopping to ask the user, and don't show them the cards: they review them in Card Creator. At the end, say in one line how many cards were made, and tell the user to go back to Card Creator in Anki to check them and press Add to Anki.

RULES (follow them exactly)
${RULEBOOK}

${request.styleExamples}

${targetGuidance(request.type)}

${IMAGE_CARDS}
An image card's box must lie mostly inside one of the pictures cut out of its slide, listed here with their boxes in the same [ymin, xmin, ymax, xmax] 0–1000 form:
${pictures || "(no slide has a picture that can be cut out, so this lecture gets no image cards)"}

The text of EVERY slide, for context (learning objectives, what gets repeated):

${allSlidesText(job)}`;
}

type Submitted = { keyPoints: string[]; cards: CardsIn["cards"]; imageCards: CardsIn["imageCards"]; accept_warnings?: boolean };

/** Keeps the cards that pass the checks; the rest go back to Claude with the rules they break. */
function takeCards(s: Session, job: Job, { keyPoints, cards, imageCards, accept_warnings }: Submitted) {
  const valid = (slide: number) => slide >= 1 && slide <= job.slides.length;
  const sentBack: string[] = [];
  let kept = 0;
  for (const c of cards) {
    const t = c.text.trim();
    const warnings = checkCard(t);
    if (!valid(c.slide)) sentBack.push(`- "${t}": slide ${c.slide} isn't in this lecture`);
    else if (warnings.length && (!accept_warnings || warnings[0].startsWith("No blanks")))
      sentBack.push(`- "${t}" (slide ${c.slide}): ${warnings.join("; ")}`);
    else {
      s.cards.push({
        id: crypto.randomUUID(),
        slide: c.slide - 1,
        text: t,
        why: c.why.trim() || undefined,
        images: [ownSlide(c.slide - 1)],
        priority: toPriority(c.priority),
        warnings,
      });
      kept++;
    }
  }
  const fraction = (v: number) => Math.min(Math.max(v / 1000, 0), 1);
  for (const ic of imageCards) {
    if (!valid(ic.slide) || !ic.condition.trim()) continue;
    const [ymin, xmin, ymax, xmax] = ic.box;
    s.ideas.push({
      slide: ic.slide - 1,
      condition: ic.condition.trim(),
      hint: ic.hint.trim(),
      features: ic.features.trim(),
      headline: ic.headline,
      answerShows: ic.answerShows,
      box: [fraction(xmin), fraction(ymin), fraction(xmax), fraction(ymax)],
    });
  }
  s.keyPoints.push(...keyPoints.map((p) => p.trim()).filter(Boolean));
  return { kept, sentBack };
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** A slide as a base64 JPEG `width` pixels wide, small enough to send to Claude. */
const slidePicture = async (jobId: string, slide: number, width = WIDTH) =>
  Buffer.from(shrinkPicture(await slidePng(jobId, slide), width, QUALITY)).toString("base64");

/** Pictures of the slides from s.next on, as many as fit in `budget` base64 characters (always at least one). */
async function nextSlides(jobId: string, s: Session, job: Job, budget: number, maxSlides: number) {
  const content: Content[] = [];
  const from = s.next;
  let used = 0;
  let n = from;
  const last = Math.min(job.slides.length, n + maxSlides);
  for (; n < last; n++) {
    let width = WIDTH;
    let data = "";
    // Shrink a slide that alone wouldn't fit; otherwise stop and let the next answer carry on.
    for (;;) {
      data = await slidePicture(jobId, n, width);
      if (used + data.length <= budget || used > 0 || width <= 400) break;
      width = Math.round(width * 0.8);
    }
    if (used > 0 && used + data.length > budget) break;
    used += data.length;
    content.push(text(`Slide ${n + 1}:${job.slides[n].pictures?.length ? ` ${picturesOf(job.slides[n])}` : ""}`));
    content.push({ type: "image", data, mimeType: "image/jpeg" });
    if (!s.slidesSeen.includes(n)) s.slidesSeen.push(n);
  }
  s.next = n;
  content.push(
    text(
      n < job.slides.length
        ? `Those were slides ${from + 1}–${n}. Call next_step with their cards to get the next ones.`
        : `Those were slides ${from + 1}–${n}, the last ones. Call next_step with their cards to finish.`,
    ),
  );
  return { content, detail: `slides ${from + 1}–${n}, ${used} base64 chars` };
}

/** Puts the lecture's cards together for Card Creator; returns the closing line and the finished status. */
async function finish(s: Session, job: Job) {
  const runTimeMs = Date.now() - s.startedAt;
  const imageCards = await makeImageCards(job, s.ideas);
  const cards = lectureCards(
    { results: [{ cards: [...s.cards, ...imageCards], keyPoints: s.keyPoints, usage: { inputTokens: 0, outputTokens: 0 } }], failed: [], lastError: "" },
    s.request.type,
    job.slides,
  );
  const model = s.model || "Claude";
  const unseen = job.slides.map((x) => x.index).filter((i) => !s.slidesSeen.includes(i));
  if (process.env.NGCC_MCP_BENCH) saveBenchRun(job, s, cards, model, runTimeMs, unseen);
  s.done = true;
  return {
    line:
      `Sent ${cards.length} cards to Card Creator (${cards.filter((c) => c.imageCard).length} image cards, ` +
      `${cards.filter((c) => c.maybe).length} marked "maybe" beyond the target) after ${(runTimeMs / 1000).toFixed(0)} s.` +
      (unseen.length ? ` Slides never read: ${unseen.map((i) => i + 1).join(", ")}.` : "") +
      " In your closing message, say how many cards were made and tell the user to go back to Card Creator in Anki to check them and press Add to Anki.",
    status: { state: "done", cards, keyPoints: s.keyPoints, model } satisfies Partial<ClaudeStatus>,
  };
}

// Question sets (lecture mode "csbl") ------------------------------------------------------------

const QuestionCard = z.object({
  question: z.string().describe("The question this card answers, as written in the question set"),
  text: z.string().describe("The cloze text"),
  why: z.string().describe("Optional ≤15-word 'why' line for the back; empty string if not needed"),
  priority: LectureCards.shape.cards.element.shape.priority,
  source: z.string().describe('Title of the reading the answer came from, or "own knowledge"'),
  fromReading: z.boolean().describe("True only if the answer was taken from one of the readings given"),
});

/** What Claude needs for a question set: the questions, the readings, the rules, in one answer. */
function questionSetBriefing(job: Job, request: ClaudeRequest): string {
  const readings = request.readings ?? [];
  const blocks = readings
    .map((r) => `<reading title="${r.title.replace(/"/g, "'")}" url="${r.url}">\n${r.text}\n</reading>`)
    .join("\n\n");
  return `Question set: ${job.name} (a case, tutorial or session plan) · ${readings.length} reading${readings.length === 1 ? "" : "s"}

WORKFLOW
1. Pick out the KNOWLEDGE questions only (e.g. "What is acanthosis nigricans?", "How does semaglutide work?"). Skip questions about one specific patient, communication or reflection questions, and health-systems or equity questions, except keep any clinically useful fact they contain.
2. Answer each knowledge question from the readings below where they cover it, otherwise from your own best medical knowledge, following the guidelines the questions and readings use. What the questions themselves state wins over older knowledge.
3. Turn the answers into cards following the rules. Cards are general knowledge, never about the patient. Put the question in "question". Put the reading's title in "source" and fromReading true only when the answer really came from a reading; otherwise source "own knowledge" and fromReading false.
4. Call next_step ONCE with all the cards as questionCards, plus 5 to 8 key take-home points as keyPoints.
5. The answer may send cards back with the rules they break: fix them and call next_step with only the fixed ones. Otherwise it says the cards went to Card Creator.
Give your model name (e.g. "Claude Sonnet 5.5") as model on every call.
Work straight through without stopping to ask the user, and don't show them the cards: they review them in Card Creator. At the end, say in one line how many cards were made, and tell the user to go back to Card Creator in Anki to check them and press Add to Anki.

RULES (follow them exactly)
${RULEBOOK}

${request.styleExamples}

${targetGuidance("csbl")}

THE QUESTIONS
<questions>
${job.sessionPlanText ?? ""}
</questions>

READING MATERIAL (${readings.length})
${blocks || "(none could be opened: answer from your own knowledge)"}`;
}

/** One step of a question set: the briefing first, then the cards in, checked, until none go back. */
async function questionSetStep(
  lectureId: string,
  s: Session,
  job: Job,
  starting: boolean,
  { keyPoints, questionCards, accept_warnings }: { keyPoints: string[]; questionCards: z.infer<typeof QuestionCard>[]; accept_warnings?: boolean },
) {
  if (starting) {
    await step(lectureId, s, "next_step", `started: question set, ${s.request.readings?.length ?? 0} readings`);
    return { content: [text(questionSetBriefing(job, s.request))] };
  }
  const sentBack: string[] = [];
  let kept = 0;
  for (const c of questionCards) {
    const t = c.text.trim();
    const warnings = checkCard(t);
    if (!c.question.trim()) sentBack.push(`- "${t}": give the question it answers`);
    else if (warnings.length && (!accept_warnings || warnings[0].startsWith("No blanks"))) sentBack.push(`- "${t}": ${warnings.join("; ")}`);
    else {
      s.cards.push({
        id: crypto.randomUUID(),
        question: c.question.trim(),
        text: t,
        why: c.why.trim() || undefined,
        images: [],
        priority: toPriority(c.priority),
        source: c.fromReading ? c.source.trim() : undefined,
        fromKnowledge: !c.fromReading,
        warnings,
      });
      kept++;
    }
  }
  s.keyPoints.push(...keyPoints.map((p) => p.trim()).filter(Boolean));
  if (sentBack.length) {
    await step(lectureId, s, "next_step", `${kept} kept, ${sentBack.length} sent back`);
    return {
      content: [
        text(
          `Kept ${kept} cards (${s.cards.length} so far).\n\nSent back: fix these and call next_step with only the fixed ones in questionCards (keep the facts, cut detail rather than splitting):\n${sentBack.join("\n")}`,
        ),
      ],
    };
  }
  const runTimeMs = Date.now() - s.startedAt;
  const questions = new Set(s.cards.map((c) => c.question)).size;
  const cards = applyTarget(flagRepeats(s.cards), cardTarget("csbl", Math.max(questions, 1)));
  s.done = true;
  await step(lectureId, s, "next_step", `finished with ${cards.length} cards`, { state: "done", cards, keyPoints: s.keyPoints, model: s.model || "Claude" });
  return {
    content: [
      text(
        `Sent ${cards.length} cards for ${questions} knowledge question${questions === 1 ? "" : "s"} to Card Creator ` +
          `(${cards.filter((c) => c.maybe).length} marked "maybe" beyond the target) after ${(runTimeMs / 1000).toFixed(0)} s. ` +
          "In your closing message, say how many cards were made and tell the user to go back to Card Creator in Anki to check them and press Add to Anki.",
      ),
    ],
  };
}

/**
 * The waiting questions with what Claude needs to answer them as the cards mean them: each card's
 * text and Extra line, its slide's text, and pictures of those slides (as many as fit). Or, with
 * none left, what to tell the user.
 */
async function questions(job: Job, waiting: ClaudeQuestion[], saved: number): Promise<Content[]> {
  const kept = saved ? `Saved ${saved} answer${saved === 1 ? "" : "s"}: Card Creator puts them on the cards. ` : "";
  if (!waiting.length)
    return [
      text(
        saved
          ? `${kept}Nothing else is waiting. Tell the user in one line that the answers are on their cards: go back to Card Creator in Anki to see them.`
          : "Card Creator has nothing waiting for this lecture. To ask something, the user highlights words on a card and presses Define or Explain.",
      ),
    ];
  const slideText = (slide?: number) => (slide !== undefined ? job.slides[slide]?.text.slice(0, 1500) : undefined);
  const list = waiting.map((a) =>
    [
      `- id ${a.id}: ${a.kind === "define" ? "DEFINE" : "EXPLAIN WHY"} "${a.term}"`,
      `  Card: ${plainText(a.card)}`,
      a.extra && `  Extra line already on the card: ${a.extra}`,
      a.question && `  Discussion question: ${a.question}`,
      slideText(a.slide) && `  Slide ${a.slide! + 1} text: ${slideText(a.slide)!.replace(/\s+/g, " ")}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  const content: Content[] = [
    text(`${kept}Lecture: ${job.name}. The student highlighted words on their cards and asked for these. Answer every one, then call next_step with answers: [{ id, text }] (just the answer as text). Don't show the answers to the user: they appear on the cards in Card Creator.

Use each card's context: answer for what the words mean or why they hold in THIS card, its slide (pictures below) and this lecture, not in general. An explanation shouldn't repeat the card's Extra line. If a highlighted term stops partway through a word (e.g. "Acinar ce" on a card about acinar cells), answer for the whole term on the card and give it as term in that answer: { id, text, term }.

DEFINE (goes in the definitions on the back of the card):
${DEFINE_SYSTEM}

EXPLAIN WHY (goes on the card's Extra line):
${EXPLAIN_SYSTEM}

QUESTIONS
${list.join("\n")}`),
  ];
  // The slides the cards came from, as Claude saw them when writing the cards.
  let used = 0;
  for (const slide of [...new Set(waiting.map((a) => a.slide).filter((s): s is number => s !== undefined))]) {
    const data = await slidePicture(job.id, slide);
    if (used + data.length > BUDGET) continue;
    used += data.length;
    content.push(text(`Slide ${slide + 1}:`), { type: "image", data, mimeType: "image/jpeg" });
  }
  return content;
}

// One tool, so Claude Desktop asks the student for permission once ("Always allow") rather than once per step.
server.registerTool(
  "next_step",
  {
    title: "Card Creator",
    description:
      "Does whatever Next-gen Card Creator has waiting for a lecture: writing Anki cards for it (lecture slides or a " +
      "question set), or answering the " +
      "Define / Explain questions the user asked about its cards. Call it first with only lecture_id. For cards, it " +
      "returns the card-writing rules and the first slides; call it again with the cards for the slides you were just " +
      "shown, and each answer brings the next slides and any cards to fix, until the cards go to Card Creator. For " +
      "questions, it lists them; call it again with your answers.",
    inputSchema: {
      lecture_id: lectureId,
      ...LectureCards.partial().shape,
      accept_warnings: z.boolean().optional()
        .describe("Only when resubmitting a card whose rule really can't be met: keep it with its warning"),
      answers: z
        .array(
          z.object({
            id: z.string().describe("The question's id"),
            text: z.string().describe("Your answer"),
            term: z.string().optional().describe("Only when the highlighted term stopped partway through a word: the whole term"),
          }),
        )
        .optional()
        .describe("Answers to Card Creator's Define / Explain questions"),
      questionCards: z.array(QuestionCard).optional().describe("Question sets only: the cards, each with the question it answers"),
      model: z.string().optional().describe('Which Claude model you are, e.g. "Claude Sonnet 5.5"'),
      max_slides: z.number().int().min(1).max(20).optional().describe("At most this many slides in the answer (default 8)"),
    },
    // It only adds to the lecture's own files in Card Creator, and reaches nothing outside this computer.
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  async ({ lecture_id, keyPoints = [], cards = [], imageCards = [], accept_warnings, answers = [], questionCards = [], model, max_slides }) => {
    userFiles(); // says so first if Card Creator hasn't been opened in Anki yet
    const job = await getJob(lecture_id).catch(() => {
      throw new Error("Card Creator has no lecture with that id. Ask the user to press Make cards with Claude in Card Creator again.");
    });
    const work = await nextWork(files, lecture_id, answers, await savedSession(lecture_id));
    if (work.kind === "questions") return { content: await questions(job, work.questions, work.saved) };
    const { request } = work;
    const starting = !work.session;
    const s: Session = work.session ?? { request, startedAt: Date.now(), steps: [], slidesSeen: [], next: 0, keyPoints: [], cards: [], ideas: [] };
    sessions.set(lecture_id, s);
    if (model) s.model = model;

    try {
      if (job.mode === "csbl") return await questionSetStep(lecture_id, s, job, starting, { keyPoints, questionCards, accept_warnings });
      const content: Content[] = [];
      let detail = "";
      let sentBack: string[] = [];
      let budget = BUDGET;
      if (starting) {
        const brief = briefing(job, request);
        content.push(text(brief));
        // The rules and slide text share the first answer with the pictures.
        budget = Math.max(BUDGET - brief.length, 0);
        detail = `started: ${job.slides.length} slides, ${request.type}`;
      } else {
        const took = takeCards(s, job, { keyPoints, cards, imageCards, accept_warnings });
        sentBack = took.sentBack;
        detail = `${took.kept} kept, ${sentBack.length} sent back, ${imageCards.length} image cards`;
        content.push(
          text(
            `Kept ${took.kept} cards (${s.cards.length} so far) and ${imageCards.length} image card picks.` +
              (sentBack.length
                ? `\n\nSent back: fix these and include only the fixed ones in your next call (keep the facts, cut detail rather than splitting):\n${sentBack.join("\n")}`
                : ""),
          ),
        );
      }

      let done: Partial<ClaudeStatus> | undefined;
      if (s.next < job.slides.length) {
        const batch = await nextSlides(lecture_id, s, job, budget, max_slides ?? 8);
        content.push(...batch.content);
        detail += `; ${batch.detail}`;
      } else if (sentBack.length) {
        content.push(text("Every slide has been read. Call next_step once more with only the fixed cards, and that finishes the lecture."));
      } else {
        const finished = await finish(s, job);
        content.push(text(finished.line));
        done = finished.status;
        detail += `; finished with ${finished.status.cards.length} cards`;
      }
      await step(lecture_id, s, "next_step", detail, done);
      return { content };
    } catch (e) {
      // Card Creator stops waiting and says what went wrong, rather than showing "working" forever.
      await status(lecture_id, s, "failed", { error: (e as Error).message }).catch(() => undefined);
      throw e;
    }
  },
);

/** The lecture as a speed-test run (scripts/bench.ts layout), so scripts/score.ts can score Claude's cards. */
function saveBenchRun(
  job: import("../lib/jobs").Job,
  s: Session,
  cards: DraftCard[],
  model: string,
  runTimeMs: number,
  unseen: number[],
) {
  const slug = job.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
  const out = path.join(root, "bench", "runs", slug, `${stamp}-claude-desktop`);
  mkdirSync(out, { recursive: true });
  writeFileSync(
    path.join(out, "run.json"),
    JSON.stringify(
      {
        label: "claude-desktop",
        lecture: job.name,
        jobId: job.id,
        type: s.request.type,
        slides: job.slides.length,
        target: cardTarget(s.request.type, contentSlides(job.slides)),
        model: `claude-desktop: ${model}`,
        settings: { width: WIDTH, quality: QUALITY, budget: BUDGET },
        runTimeMs,
        failedSlides: unseen.map((i) => i + 1),
        steps: s.steps,
        keyPoints: s.keyPoints,
        cards,
      },
      null,
      2,
    ),
  );
}

await server.connect(new StdioServerTransport());
console.error("next-gen-card-creator MCP server ready");
// Tells the add-on the extension is set up, so its Claude steps tick themselves off
// (addon/__init__.py claude_connected). Claude Desktop starts the server when it opens.
putFile("claude-connected.json", JSON.stringify({ at: new Date().toISOString() })).catch(() => {
  // Anki not opened yet: the add-on shows the step as not done, which is true enough.
});
