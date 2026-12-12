import { describe, expect, it } from "vitest";
import type { ClaudeQuestion } from "./claude";
import { draftReducer, emptyDraft, startsTicked, tickedAtStart, type Card, type DraftEvent, type DraftState } from "./draft";
import type { DraftCard } from "./rules";

let n = 0;
const fresh = (text: string, more: Partial<DraftCard> = {}): DraftCard => ({
  id: `card-${++n}`,
  slide: 0,
  text,
  images: [],
  priority: 2,
  warnings: [],
  ...more,
});
const card = (text: string, more: Partial<Card> = {}): Card => ({ ...fresh(text), include: true, ...more });

const run = (state: DraftState, ...events: DraftEvent[]) => events.reduce(draftReducer, state);
const loaded = (...cards: Card[]) => run(emptyDraft, { type: "load", cards });
const texts = (s: DraftState) => s.cards.map((c) => c.text);

describe("which cards start ticked", () => {
  it("leaves out cards beyond the target, repeats, and pictures that give the answer away", () => {
    expect(startsTicked(fresh("{{c1::a}}"))).toBe(true);
    expect(startsTicked(fresh("{{c1::a}}", { maybe: true }))).toBe(false);
    expect(startsTicked(fresh("{{c1::a}}", { duplicateOf: "an older card" }))).toBe(false);
    expect(startsTicked(fresh("Name it", { imageCard: { condition: "STEMI", answerShows: true } }))).toBe(false);
    expect(tickedAtStart([fresh("{{c1::a}}"), fresh("{{c1::b}}", { maybe: true })]).map((c) => c.include)).toEqual([true, false]);
  });
});

describe("undo", () => {
  it("joins quick edits to one box into one step, and nothing else", () => {
    const a = card("{{c1::a}}");
    let s = loaded(a);
    s = run(
      s,
      { type: "edit", id: a.id, patch: { text: "{{c1::ab}}" }, key: "text", at: 1000 },
      { type: "edit", id: a.id, patch: { text: "{{c1::abc}}" }, key: "text", at: 1500 },
    );
    expect(s.undo).toHaveLength(1);
    s = run(s, { type: "edit", id: a.id, patch: { text: "{{c1::abcd}}" }, key: "text", at: 3000 }); // a pause
    s = run(s, { type: "edit", id: a.id, patch: { why: "Because" }, key: "why", at: 3100 }); // another box
    expect(s.undo).toHaveLength(3);
    s = run(s, { type: "undo" }, { type: "undo" });
    expect(texts(s)).toEqual(["{{c1::abc}}"]);
    s = run(s, { type: "undo" });
    expect(texts(s)).toEqual(["{{c1::a}}"]);
    expect(run(s, { type: "undo" })).toBe(s);
  });

  it("starts again when cards are loaded, and keeps the last 100 steps", () => {
    const a = card("{{c1::a}}");
    let s = loaded(a);
    for (let i = 0; i < 120; i++) s = run(s, { type: "edit", id: a.id, patch: { why: `${i}` }, at: i });
    expect(s.undo).toHaveLength(100);
    expect(run(s, { type: "load", cards: [a] }).undo).toEqual([]);
  });
});

describe("changing cards", () => {
  it("checks a card again when its text changes", () => {
    const a = card("{{c1::a}}");
    const s = run(loaded(a), { type: "edit", id: a.id, patch: { text: "no blanks now" }, at: 0 });
    expect(s.cards[0].warnings[0]).toMatch(/^No blanks/);
  });

  it("adds a card after the last one of its slide, with its slide on the back", () => {
    const s = run(loaded(card("one", { slide: 1 }), card("two", { slide: 2 }), card("three", { slide: 3 })), { type: "add", id: "new", slide: 2 });
    expect(s.cards.map((c) => c.id).indexOf("new")).toBe(2);
    expect(s.cards[2].images).toEqual([expect.objectContaining({ slide: 2, front: false })]);
  });

  it("combines cards into the first one's place, as one step", () => {
    const [a, b, c] = [card("{{c1::Troponin}} rises", { maybe: true }), card("{{c1::CK-MB}} rises", { priority: 1 }), card("{{c1::other}}")];
    const s = run(loaded(a, b, c), { type: "combine", ids: [b.id, a.id] });
    expect(s.cards).toHaveLength(2);
    expect(s.cards[0]).toMatchObject({ id: a.id, include: true, maybe: false, priority: 1 });
    expect(s.cards[0].text).toContain("{{c2::");
    expect(s.undo).toHaveLength(1);
    expect(run(loaded(a, b), { type: "combine", ids: [a.id] }).undo).toEqual([]);
  });
});

describe("cards written again", () => {
  it("replaces a slide's cards in slide order, ticking the new ones by the same rule as a fresh run", () => {
    const keep = card("{{c1::Aspirin}} is given first", { slide: 0 });
    const old = card("{{c1::Old}} card", { slide: 1 });
    const later = card("{{c1::Later}} slide", { slide: 2, include: false });
    const s = run(loaded(keep, old, later), {
      type: "regenerated",
      slides: [1],
      slideCount: 30,
      cards: [
        fresh("{{c1::New}} card", { slide: 1 }),
        fresh("Name this ECG", { slide: 1, imageCard: { condition: "STEMI", answerShows: true } }),
        fresh("{{c1::Aspirin}} is given first", { slide: 1 }),
      ],
    });
    expect(texts(s)).toEqual(["{{c1::Aspirin}} is given first", "{{c1::New}} card", "Name this ECG", "{{c1::Aspirin}} is given first", "{{c1::Later}} slide"]);
    // Before, a regenerated image card whose picture gives the answer away started ticked.
    expect(s.cards.map((c) => c.include)).toEqual([true, true, false, false, false]);
  });

  it("adds a question set's extra cards after the rest, a repeat unticked", () => {
    const s = run(loaded(card("{{c1::Aspirin}} is given first", { slide: undefined })), {
      type: "more",
      cards: [fresh("{{c1::Heparin}} next", { slide: undefined }), fresh("{{c1::Aspirin}} is given first", { slide: undefined })],
    });
    expect(s.cards.map((c) => [c.text, c.include])).toEqual([
      ["{{c1::Aspirin}} is given first", true],
      ["{{c1::Heparin}} next", true],
      ["{{c1::Aspirin}} is given first", false],
    ]);
  });
});

describe("Claude's answers", () => {
  it("puts each answer on its card, definitions on the back and explanations on the Extra line, as one step", () => {
    const a = card("{{c1::Acinar cells}} make enzymes");
    const b = card("{{c1::Troponin}} rises", { why: "Heart muscle damage." });
    const q = (id: string, cardId: string, kind: "define" | "explain", term: string): ClaudeQuestion => ({ id, kind, cardId, term, card: "" });
    const s = run(loaded(a, b), {
      type: "answers",
      got: [
        { question: q("q1", a.id, "define", "Acinar ce"), answer: { id: "q1", text: " Cells that make pancreatic juice. ", term: "Acinar cells" } },
        { question: q("q2", b.id, "explain", "rises"), answer: { id: "q2", text: "It leaks from dying cells." } },
      ],
    });
    expect(s.cards[0].definitions).toEqual([{ term: "Acinar cells", definition: "Cells that make pancreatic juice." }]);
    expect(s.cards[1].why).toBe("Heart muscle damage. It leaks from dying cells.");
    expect(s.undo).toHaveLength(1);
  });
});
