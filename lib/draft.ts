// A Draft (GLOSSARY.md): a lecture's cards while the student checks, edits and ticks them, before
// they go to Anki. Every change to the cards is an event here, with the undo history kept alongside,
// so the rules live in one place: the page (app/page.tsx) renders the cards and dispatches events.

import type { Answered } from "./claude";
import { combineCloze } from "./cloze";
import { flagRepeats } from "./dedupe";
import { mergeDefinitions, mergeImages, ownSlide, type CardImage, type Definition } from "./extras";
import { flagTextRepeats, limitImageCards } from "./lecture-run";
import { checkCard, type DraftCard } from "./rules";

/** A card in the draft, ticked when it goes to Anki. */
export type Card = DraftCard & { include: boolean };

/**
 * Whether a new card starts ticked: not beyond the lecture's target ("maybe"), not a probable
 * repeat, and not an image card whose picture gives the answer away.
 */
export const startsTicked = (c: DraftCard) => !c.maybe && !c.duplicateOf && !c.imageCard?.answerShows;

export const tickedAtStart = (cards: DraftCard[]): Card[] => cards.map((c) => ({ ...c, include: startsTicked(c) }));

export const withDefinition = (c: Card, d: Definition): Card => ({ ...c, definitions: [...(c.definitions ?? []), d] });

export const withExplanation = (c: Card, text: string): Card => ({ ...c, why: c.why ? `${c.why} ${text}` : text });

export type DraftState = {
  cards: Card[];
  /** The cards before each step, latest last (at most 100). */
  undo: Card[][];
  /** The last edit's join key and time, so quick edits to one box make one undo step. */
  last: { key: string; at: number };
};

export const emptyDraft: DraftState = { cards: [], undo: [], last: { key: "", at: 0 } };

export type DraftEvent =
  /** A fresh run's cards or a reopened draft: the undo history starts again. */
  | { type: "load"; cards: Card[] }
  /** `key` joins edits to the same box of a card within a second into one undo step (typing). */
  | { type: "edit"; id: string; patch: Partial<Card>; key?: string; at: number }
  | { type: "remove"; id: string }
  /** A new card after the last one of its slide or question. */
  | { type: "add"; id: string; slide?: number; question?: string }
  /** Several cards merged into one, blanks renumbered so none overlap. */
  | { type: "combine"; ids: string[] }
  /** Some slides written again: their cards are replaced, keeping slide order. */
  | { type: "regenerated"; slides: number[]; cards: DraftCard[]; slideCount: number }
  /** More cards for a question set (from uploaded readings), after the rest. */
  | { type: "more"; cards: DraftCard[] }
  | { type: "define"; id: string; definition: Definition }
  | { type: "explain"; id: string; text: string }
  | { type: "image"; id: string; image: CardImage }
  /** Claude's answers to Questions for Claude, each onto its card. */
  | { type: "answers"; got: Answered[] }
  | { type: "undo" };

const NO_EDIT = { key: "", at: 0 };

export function draftReducer(state: DraftState, event: DraftEvent): DraftState {
  if (event.type === "load") return { cards: event.cards, undo: [], last: NO_EDIT };
  if (event.type === "undo") {
    const prev = state.undo.at(-1);
    return prev ? { cards: prev, undo: state.undo.slice(0, -1), last: NO_EDIT } : state;
  }
  const next = changed(state.cards, event);
  if (next === state.cards) return state;
  const key = event.type === "edit" && event.key ? `${event.id}:${event.key}` : "";
  const at = event.type === "edit" ? event.at : 0;
  const joined = !!key && state.last.key === key && at - state.last.at < 1000;
  return { cards: next, undo: joined ? state.undo : [...state.undo, state.cards].slice(-100), last: { key, at } };
}

const onCard = (cards: Card[], id: string, fn: (c: Card) => Card) => cards.map((c) => (c.id === id ? fn(c) : c));

/** Fresh cards start ticked by the one rule, once repeats of the cards around them are flagged. */
const tickFresh = (cards: Card[], fresh: Set<string>) => cards.map((c) => (fresh.has(c.id) ? { ...c, include: startsTicked(c) } : c));

function changed(cards: Card[], event: Exclude<DraftEvent, { type: "load" | "undo" }>): Card[] {
  switch (event.type) {
    case "edit":
      return onCard(cards, event.id, (c) => {
        const next = { ...c, ...event.patch };
        if (event.patch.text !== undefined) next.warnings = checkCard(next.text);
        return next;
      });
    case "remove":
      return cards.filter((c) => c.id !== event.id);
    case "add": {
      const { id, slide, question } = event;
      const card: Card = {
        id,
        slide,
        question,
        text: "<b>Subject</b> … {{c1::answer}}",
        images: slide !== undefined ? [ownSlide(slide)] : [],
        priority: 2,
        warnings: [],
        include: true,
      };
      const last = cards.findLastIndex((c) => (slide !== undefined ? c.slide === slide : c.question === question));
      return last === -1 ? [...cards, card] : [...cards.slice(0, last + 1), card, ...cards.slice(last + 1)];
    }
    case "combine": {
      const ids = new Set(event.ids);
      const picked = cards.filter((c) => ids.has(c.id));
      if (picked.length < 2) return cards;
      const text = combineCloze(picked.map((c) => c.text));
      const merged: Card = {
        ...picked[0],
        text,
        warnings: checkCard(text),
        include: true,
        maybe: false,
        duplicateOf: undefined,
        why: picked.map((c) => c.why).filter(Boolean).join(" ") || undefined,
        images: mergeImages(picked.map((c) => c.images)),
        definitions: mergeDefinitions(picked.map((c) => c.definitions)),
        priority: Math.min(...picked.map((c) => c.priority)) as 1 | 2 | 3,
        fromKnowledge: picked.some((c) => c.fromKnowledge) || undefined,
        source: [...new Set(picked.map((c) => c.source).filter(Boolean))].join("; ") || undefined,
      };
      return cards.flatMap((c) => (c.id === picked[0].id ? [merged] : ids.has(c.id) ? [] : [c]));
    }
    case "regenerated": {
      const redone = new Set(event.slides);
      const fresh = tickedAtStart(event.cards);
      const kept = cards.filter((c) => !redone.has(c.slide ?? -1));
      const all = [...kept, ...fresh].sort((a, b) => (a.slide ?? 0) - (b.slide ?? 0));
      return tickFresh(limitImageCards(flagTextRepeats(all), event.slideCount), new Set(fresh.map((c) => c.id)));
    }
    case "more": {
      const fresh = tickedAtStart(event.cards);
      return tickFresh(flagRepeats([...cards, ...fresh]), new Set(fresh.map((c) => c.id)));
    }
    case "define":
      return onCard(cards, event.id, (c) => withDefinition(c, event.definition));
    case "explain":
      return onCard(cards, event.id, (c) => withExplanation(c, event.text));
    case "image":
      return onCard(cards, event.id, (c) => ({ ...c, images: [...c.images, event.image] }));
    case "answers":
      return cards.map((card) =>
        event.got.reduce<Card>((c, { question, answer }) => {
          if (question.cardId !== c.id) return c;
          const text = answer.text.trim();
          // Claude names the whole term when the highlight stopped partway through it.
          const term = answer.term?.trim() || question.term;
          return question.kind === "define" ? withDefinition(c, { term, definition: text }) : withExplanation(c, text);
        }, card),
      );
  }
}
