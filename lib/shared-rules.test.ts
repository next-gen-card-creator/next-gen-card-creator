// The rules the TypeScript side shares with the add-on's Python, against addon/tests/cases.json
// (addon/tests/test_shared_rules.py checks the same cases).

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ankiTag, mediaName } from "./apkg";
import { pointerFolder } from "./pointer";
import { isCloze } from "./style";

const cases = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "addon", "tests", "cases.json"), "utf8")) as {
  mediaName: { bytesHex: string; ext: string; name: string }[];
  ankiTag: [string, string][];
  isCloze: [string, boolean][];
  pointerFolder: { platform: string; env: Record<string, string>; home: string; folder: string }[];
};

describe("rules shared with the add-on's Python", () => {
  it("names media by content", () => {
    for (const c of cases.mediaName) expect(mediaName(Buffer.from(c.bytesHex, "hex"), c.ext)).toBe(c.name);
  });

  it("joins the words of a tag", () => {
    for (const [tag, expected] of cases.ankiTag) expect(ankiTag(tag)).toBe(expected);
  });

  it("tells cloze notes apart", () => {
    for (const [text, expected] of cases.isCloze) expect(isCloze(text)).toBe(expected);
  });

  it("finds the pointer folder on every system", () => {
    for (const c of cases.pointerFolder) expect(pointerFolder(c.platform, c.env, c.home)).toBe(c.folder);
  });
});
