import type { Flashcard, IdentifiedFlashcard } from "../core/domain/card.js";
import { computeCardHash, computeCueHash } from "../core/edits/card-hash.js";
import type { TextEdit } from "../core/edits/apply-text-edits.js";
import { insertCardAnchors } from "../core/edits/insert-card-anchors.js";
import { extractCardsFromMarkdown } from "../core/parse/extract-cards.js";
import { buildSyncPlan } from "../core/sync/build-sync-plan.js";
import { parseCardFrontmatter } from "../core/sync/parse-card-frontmatter.js";
import type { ParsedCardFrontmatter } from "../core/sync/parse-card-frontmatter.js";
import type { SyncPlan } from "../core/sync/sync-plan.js";
import type { FlashcardsSettings } from "../core/config/settings.js";

const BLOCK_ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

/**
 * Default v2 blockId generator: 4 chars from the Crockford-style alphabet
 * (omits `l, o, 0, 1`). Uses Math.random — sufficient for collision
 * resistance within a single note, and avoids `crypto.getRandomValues`
 * test-environment fragility.
 */
export function defaultGenerateBlockId(): string {
  let out = "q-";
  for (let i = 0; i < 4; i++) {
    const idx = Math.floor(Math.random() * BLOCK_ID_ALPHABET.length);
    out += BLOCK_ID_ALPHABET[idx];
  }
  return out;
}

export interface PreviewSyncPlanInput {
  generateBlockId?: () => string;
  markdown: string;
  notePath: string;
  settings: FlashcardsSettings;
}

export interface PreviewSyncPlanResult {
  cards: Flashcard[];
  create: number;
  delete: number;
  frontmatter: ParsedCardFrontmatter;
  identifiedCards: IdentifiedFlashcard[];
  insertEdits: TextEdit[];
  lints: string[];
  plan: SyncPlan;
  update: number;
}

/**
 * Shared Phase A/B planning pipeline: extract → assign anchors → resolve
 * atomic-card identity by cue match → diff against frontmatter. Both
 * `syncNote` (which applies the resulting edits) and the status-bar preview
 * (in-memory only) MUST go through this single function so cue-matching
 * semantics can never diverge between the two call sites again (WI-9).
 */
export function previewSyncPlan(
  input: PreviewSyncPlanInput,
): PreviewSyncPlanResult {
  const {
    generateBlockId = defaultGenerateBlockId,
    markdown,
    notePath,
    settings,
  } = input;

  const extracted = extractCardsFromMarkdown(markdown, {
    notePath,
    settings,
  });
  const { cards } = extracted;
  const lints = [...extracted.lints, ...extracted.warnings];
  const frontmatter = parseCardFrontmatter(markdown);

  if (cards.length === 0) {
    // A note can lose its last card while its `flashcards:` map still links
    // to live Anki notes, so orphans must reach delete-safety here too. An
    // entry whose anchor is still in the body is not an orphan: its card is
    // there but not parsed (changed separator or tag, legacy v1 syntax), and
    // deleting it would throw away review history. Atomic entries never have
    // a body anchor, so they always count as orphans.
    const orphans = frontmatter.entries.filter(
      (entry) => !markdown.includes(`^${entry.blockId}`),
    );
    const plan = buildSyncPlan({
      cards: [],
      computeHash: computeCardHash,
      frontmatter: { ...frontmatter, entries: orphans },
    });
    return {
      cards: [],
      create: plan.create.length,
      delete: plan.delete.length,
      frontmatter,
      identifiedCards: [],
      insertEdits: [],
      lints,
      plan,
      update: plan.update.length,
    };
  }

  const insert = insertCardAnchors({ cards, generateBlockId, markdown });

  // WI-9 (I3/I4): atomic cards carry no body anchor, so their identity is
  // resolved by cue match against the note's existing `flashcards:` map —
  // before plan building, so a matched card inherits the entry's blockId
  // (and therefore its `nid`, preserving scheduling). Map construction over
  // an array iterates in file order, so a duplicate cue's LAST occurrence in
  // the frontmatter wins the tie-break (matches sync-note's own history).
  const existingCueEntries = new Map(
    frontmatter.entries
      .filter((e) => e.cue !== undefined)
      .map((e) => [e.cue!, e]),
  );
  const identifiedCards = insert.cards.map((card) => {
    if (card.source.syntax !== "atomic") return card;
    // Computed ONCE here, from the raw extracted front — carried on the card
    // for every downstream stage (frontmatter writers, media rewrite) so it's
    // never recomputed from a front the media pipeline may have rewritten.
    const cue = computeCueHash(card.kind, card.front);
    const match = existingCueEntries.get(cue);
    return match
      ? { ...card, blockId: match.blockId, cue }
      : { ...card, cue };
  });

  const plan = buildSyncPlan({
    cards: identifiedCards,
    computeHash: computeCardHash,
    frontmatter,
  });

  return {
    cards,
    create: plan.create.length,
    delete: plan.delete.length,
    frontmatter,
    identifiedCards,
    insertEdits: insert.edits,
    lints,
    plan,
    update: plan.update.length,
  };
}
