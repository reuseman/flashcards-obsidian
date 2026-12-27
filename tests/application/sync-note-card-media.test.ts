import type { App } from "obsidian";
import { describe, expect, it, vi } from "vitest";

import { AnkiConnectClient } from "../../src/adapters/anki/anki-connect-client.js";
import { uploadMedia } from "../../src/adapters/anki/upload-media.js";
import {
  buildMediaRewriteMap,
  resolveMedia,
} from "../../src/adapters/obsidian/media-resolver.js";
import type { ObsidianMarkdownRepository } from "../../src/adapters/obsidian/obsidian-markdown-repository.js";
import type { MarkdownNote } from "../../src/application/ports.js";
import { syncNote, type MediaPipeline } from "../../src/application/sync-note.js";
import {
  DEFAULT_SETTINGS,
  type FlashcardsSettings,
} from "../../src/core/config/settings.js";
import {
  ANKI_MODEL_BASIC,
  ANKI_MODEL_CLOZE,
  ANKI_MODEL_REMINDER,
  ANKI_MODEL_REVERSED,
} from "../../src/core/render/render-card.js";
import { bootAllV2, makeFakeFetch, ok } from "../_utils/fake-fetch.js";

const ALL_MODELS = [
  ANKI_MODEL_BASIC,
  ANKI_MODEL_REVERSED,
  ANKI_MODEL_CLOZE,
  ANKI_MODEL_REMINDER,
];
const VAULT = "MyVault";
const NOTE_PATH = "notes/lecture.md";

function settingsWith(
  overrides: Partial<FlashcardsSettings> = {},
): FlashcardsSettings {
  return { ...DEFAULT_SETTINGS, folderBasedDecks: false, ...overrides };
}

function makeNote(markdown: string): MarkdownNote {
  return {
    file: {} as MarkdownNote["file"],
    markdown,
    name: "lecture",
    path: NOTE_PATH,
  };
}

function makeFakeRepository(initial: string): ObsidianMarkdownRepository {
  let current = initial;
  return {
    async getActiveNote() {
      return makeNote(current);
    },
    async saveNote(_note: MarkdownNote, markdown: string) {
      current = markdown;
    },
  } as unknown as ObsidianMarkdownRepository;
}

function seededGenerator(ids: string[]): () => string {
  let i = 0;
  return () => {
    const next = ids[i] ?? `q-zz${i}`;
    i++;
    return next;
  };
}

describe("syncNote - card-scoped media extraction (issue #249)", () => {
  it("does not invoke mediaPipeline when media embeds exist only outside cards", async () => {
    const md = [
      "## Lecture recording",
      "",
      "![[lecture-244mb.webm]]",
      "",
      "![cover](cover.png)",
      "",
      "## Flashcards",
      "",
      "What is ATP?::Energy currency of the cell.",
      "",
    ].join("\n");

    const pipelineSpy = vi.fn<MediaPipeline>(async (refs) => ({
      errors: [],
      rewriteMap: Object.fromEntries(
        refs.map((r) => [
          r.filename,
          { finalName: `h-${r.filename}`, kind: r.kind },
        ]),
      ),
      upload: async () => undefined,
    }));

    const { calls, fetch } = makeFakeFetch([
      ...bootAllV2(ALL_MODELS),
      ok(["Default"]),
      ok(1001),
    ]);

    const result = await syncNote({
      ankiClient: new AnkiConnectClient({ fetch }),
      generateBlockId: seededGenerator(["q-aaaa"]),
      mediaPipeline: pipelineSpy,
      note: makeNote(md),
      repository: makeFakeRepository(md),
      settings: settingsWith(),
      vaultName: VAULT,
    });

    expect(result.status).toBe("ok");
    expect(result.mediaErrors).toBeUndefined();
    expect(result.ankiResults?.creates).toHaveLength(1);
    expect(result.cacheCandidate).toBeDefined();
    expect(pipelineSpy).not.toHaveBeenCalled();
    expect(calls.map((c) => c.action)).not.toContain("multi");
  });

  it("extracts only media inside card content across card syntaxes and ignores outside embeds", async () => {
    const md = [
      "## Lecture",
      "",
      "![[outside-recording.webm]]",
      "![](outside-missing.png)",
      "![[outside-clip.mp3]]",
      "",
      "## Cards",
      "",
      "Inline ![[inline-img.png|200]]::Answer ![](inline-audio.mp3)",
      "",
      "Cloze with ==![[cloze-img.png]]== inside.",
      "",
      "> [!CARD] Callout question",
      "> Answer ![[callout-img.png]]",
      "> ```",
      "> ![[code-ignored.png]]",
      "> ```",
      "",
      "### Heading card #card",
      "",
      "Multiline body ![alt text](hashtag-img.png)",
      "",
      "### Non-card sibling heading",
      "",
      "![[after-heading.webm]]",
      "",
      "```flashcard",
      "front: Fenced ![[fenced-img.png]]",
      "back: Fenced answer",
      "```",
      "",
    ].join("\n");

    const seenFilenames: string[] = [];
    const mediaPipeline: MediaPipeline = async (refs) => {
      seenFilenames.push(...refs.map((r) => r.filename));
      return {
        errors: [],
        rewriteMap: Object.fromEntries(
          refs.map((r) => [
            r.filename,
            { finalName: `h-${r.filename}`, kind: r.kind },
          ]),
        ),
      };
    };

    const { calls, fetch } = makeFakeFetch([
      ...bootAllV2(ALL_MODELS),
      ok(["Default"]),
      ok(2001),
      ok(2002),
      ok(2003),
      ok(2004),
      ok(2005),
    ]);

    const result = await syncNote({
      ankiClient: new AnkiConnectClient({ fetch }),
      generateBlockId: seededGenerator([
        "q-aaaa",
        "q-bbbb",
        "q-cccc",
        "q-dddd",
        "q-eeee",
      ]),
      mediaPipeline,
      note: makeNote(md),
      repository: makeFakeRepository(md),
      settings: settingsWith(),
      vaultName: VAULT,
    });

    expect(result.status).toBe("ok");
    expect(result.mediaErrors).toBeUndefined();
    expect(result.ankiResults?.creates).toHaveLength(5);
    expect(seenFilenames).toEqual([
      "inline-img.png",
      "inline-audio.mp3",
      "cloze-img.png",
      "callout-img.png",
      "hashtag-img.png",
      "fenced-img.png",
    ]);

    const addNotes = calls
      .filter((c) => c.action === "addNote")
      .map(
        (c) =>
          (c.params as { note: { fields: Record<string, string> } }).note
            .fields,
      );
    expect(addNotes.some((f) => f.Front?.includes('src="h-inline-img.png"'))).toBe(true);
    expect(addNotes.some((f) => f.Back?.includes("[sound:h-inline-audio.mp3]"))).toBe(true);
    expect(addNotes.some((f) => f.Text?.includes('src="h-cloze-img.png"'))).toBe(true);
    expect(addNotes.some((f) => f.Back?.includes('src="h-callout-img.png"'))).toBe(true);
    expect(addNotes.some((f) => f.Back?.includes('src="h-hashtag-img.png"'))).toBe(true);
    expect(addNotes.some((f) => f.Front?.includes('src="h-fenced-img.png"'))).toBe(true);
  });

  it("never reads or uploads outside media when wired to resolveMedia and uploadMedia", async () => {
    const md = [
      "## Recording",
      "",
      "![[huge-lecture.webm]]",
      "",
      "## Card",
      "",
      "Question ![[small.png]]::Answer",
      "",
    ].join("\n");

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const readPaths: string[] = [];
    const lookupPaths: string[] = [];
    const fakeApp = {
      metadataCache: {
        getFirstLinkpathDest(name: string) {
          lookupPaths.push(name);
          if (name === "small.png" || name === "huge-lecture.webm") {
            return { path: name };
          }
          return null;
        },
      },
      vault: {
        async readBinary(file: { path: string }) {
          readPaths.push(file.path);
          if (file.path === "huge-lecture.webm") {
            throw new Error("OOM: outside media must not be read");
          }
          return pngBytes.slice().buffer;
        },
      },
    } as unknown as App;

    const { calls, fetch } = makeFakeFetch([
      ...bootAllV2(ALL_MODELS),
      ok(["Default"]),
      ok([null]), // multi([storeMediaFile])
      ok(3001), // addNote
    ]);
    const ankiClient = new AnkiConnectClient({ fetch });

    const mediaPipeline: MediaPipeline = async (refs, sourcePath) => {
      const resolution = await resolveMedia(fakeApp, sourcePath, refs);
      return {
        errors: resolution.errors.map((e) => ({
          filename: e.filename,
          reason: e.reason,
        })),
        rewriteMap: buildMediaRewriteMap(refs, resolution.resolved),
        upload: () => uploadMedia(ankiClient, resolution.resolved.values()),
      };
    };

    const result = await syncNote({
      ankiClient,
      generateBlockId: seededGenerator(["q-aaaa"]),
      mediaPipeline,
      note: makeNote(md),
      repository: makeFakeRepository(md),
      settings: settingsWith(),
      vaultName: VAULT,
    });

    expect(result.status).toBe("ok");
    expect(result.mediaErrors).toBeUndefined();
    expect(lookupPaths).toEqual(["small.png"]);
    expect(readPaths).toEqual(["small.png"]);

    const multiCall = calls.find((c) => c.action === "multi");
    expect(multiCall).toBeDefined();
    const actions = (
      multiCall!.params as { actions: Array<{ action: string; params: { filename: string } }> }
    ).actions;
    expect(actions).toHaveLength(1);
    expect(actions[0]!.action).toBe("storeMediaFile");
    expect(actions[0]!.params.filename).toMatch(/\.png$/);
  });

  it("deduplicates shared media across cards and drops every card referencing an unresolved file", async () => {
    const md = [
      "Outside ![[outside.webm]]",
      "",
      "Q1 ![[missing.png]] and ![[missing.png]]::A1 ![[ok.png]]",
      "",
      "Q2 ![[missing.png]]::A2",
      "",
      "Q3 ![[ok.png]]::A3",
      "",
    ].join("\n");

    const seenFilenames: string[] = [];
    const mediaPipeline: MediaPipeline = async (refs) => {
      seenFilenames.push(...refs.map((r) => r.filename));
      return {
        errors: [{ filename: "missing.png", reason: "not-found" }],
        rewriteMap: {
          "ok.png": { finalName: "h-ok.png", kind: "image" },
        },
      };
    };

    const { calls, fetch } = makeFakeFetch([
      ...bootAllV2(ALL_MODELS),
      ok(["Default"]),
      ok(4001),
    ]);

    const result = await syncNote({
      ankiClient: new AnkiConnectClient({ fetch }),
      generateBlockId: seededGenerator(["q-aaaa", "q-bbbb", "q-cccc"]),
      mediaPipeline,
      note: makeNote(md),
      repository: makeFakeRepository(md),
      settings: settingsWith(),
      vaultName: VAULT,
    });

    expect(result.status).toBe("ok");
    expect(seenFilenames).toEqual(["missing.png", "ok.png"]);
    expect(result.mediaErrors).toEqual([
      {
        blockId: "q-aaaa",
        errors: [{ filename: "missing.png", reason: "not-found" }],
      },
      {
        blockId: "q-bbbb",
        errors: [{ filename: "missing.png", reason: "not-found" }],
      },
    ]);
    const addNotes = calls.filter((c) => c.action === "addNote");
    expect(addNotes).toHaveLength(1);
    const fields = (
      addNotes[0]!.params as { note: { fields: Record<string, string> } }
    ).note.fields;
    expect(fields.Front).toContain('src="h-ok.png"');
  });

  it("extracts heading-context media only when heading context is enabled", async () => {
    const md = [
      "## Anatomy ![[heart.png]]",
      "",
      "![[outside-audio.webm]]",
      "",
      "Q1::A1",
      "",
    ].join("\n");

    const seenWithContext: string[] = [];
    const fetch1 = makeFakeFetch([
      ...bootAllV2(ALL_MODELS),
      ok(["Default"]),
      ok(5001),
    ]);
    const res1 = await syncNote({
      ankiClient: new AnkiConnectClient({ fetch: fetch1.fetch }),
      generateBlockId: seededGenerator(["q-aaaa"]),
      mediaPipeline: async (refs) => {
        seenWithContext.push(...refs.map((r) => r.filename));
        return {
          errors: [],
          rewriteMap: {
            "heart.png": { finalName: "h-heart.png", kind: "image" },
          },
        };
      },
      note: makeNote(md),
      repository: makeFakeRepository(md),
      settings: settingsWith({ contextStrategy: "headings" }),
      vaultName: VAULT,
    });
    expect(res1.status).toBe("ok");
    expect(seenWithContext).toEqual(["heart.png"]);
    const created1 = fetch1.calls.find((c) => c.action === "addNote")!.params as {
      note: { fields: Record<string, string> };
    };
    expect(created1.note.fields.Context).toContain('src="h-heart.png"');

    const pipelineWithoutContext = vi.fn<MediaPipeline>(async () => ({
      errors: [],
      rewriteMap: {},
    }));
    const fetch2 = makeFakeFetch([
      ...bootAllV2(ALL_MODELS),
      ok(["Default"]),
      ok(5002),
    ]);
    const res2 = await syncNote({
      ankiClient: new AnkiConnectClient({ fetch: fetch2.fetch }),
      generateBlockId: seededGenerator(["q-aaaa"]),
      mediaPipeline: pipelineWithoutContext,
      note: makeNote(md),
      repository: makeFakeRepository(md),
      settings: settingsWith({ contextStrategy: "none" }),
      vaultName: VAULT,
    });
    expect(res2.status).toBe("ok");
    expect(pipelineWithoutContext).not.toHaveBeenCalled();

    const fetch3 = makeFakeFetch([...bootAllV2(ALL_MODELS)]);
    const res3 = await syncNote({
      ankiClient: new AnkiConnectClient({ fetch: fetch3.fetch }),
      generateBlockId: seededGenerator(["q-aaaa"]),
      mediaPipeline: async () => ({
        errors: [{ filename: "heart.png", reason: "not-found" }],
        rewriteMap: {},
      }),
      note: makeNote(md),
      repository: makeFakeRepository(md),
      settings: settingsWith({ contextStrategy: "headings" }),
      vaultName: VAULT,
    });
    expect(res3.status).toBe("ok");
    expect(res3.mediaErrors).toEqual([
      {
        blockId: "q-aaaa",
        errors: [{ filename: "heart.png", reason: "not-found" }],
      },
    ]);
    expect(fetch3.calls.map((c) => c.action)).not.toContain("addNote");
  });

  it("extracts only first-paragraph media for atomic notes and ignores later body media", async () => {
    const md = [
      "---",
      "test: title",
      "---",
      "",
      "First paragraph with ![[first-para.png]].",
      "",
      "## Full lecture",
      "",
      "![[huge-lecture.webm]]",
      "",
    ].join("\n");

    const seenFilenames: string[] = [];
    const { fetch } = makeFakeFetch([
      ...bootAllV2(ALL_MODELS),
      ok(["Default"]),
      ok(6001),
    ]);

    const result = await syncNote({
      ankiClient: new AnkiConnectClient({ fetch }),
      generateBlockId: seededGenerator(["q-aaaa"]),
      mediaPipeline: async (refs) => {
        seenFilenames.push(...refs.map((r) => r.filename));
        return {
          errors: [],
          rewriteMap: {
            "first-para.png": { finalName: "h-first-para.png", kind: "image" },
          },
        };
      },
      note: makeNote(md),
      repository: makeFakeRepository(md),
      settings: settingsWith(),
      vaultName: VAULT,
    });

    expect(result.status).toBe("ok");
    expect(seenFilenames).toEqual(["first-para.png"]);
  });
});
