// The page's list of requests (requests.ts) against what the add-on's Python answers
// (HANDLERS, BACKGROUND and OPS in addon/__init__.py), and requests.ts as the only caller of py().

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REQUEST_NAMES } from "./requests";

const addon = path.join(import.meta.dirname, "..", "..");

/** The keys of the dict literals `NAME = {...}` in addon/__init__.py. */
function pythonNames(): string[] {
  const source = readFileSync(path.join(addon, "__init__.py"), "utf8");
  return ["HANDLERS", "BACKGROUND", "OPS"].flatMap((dict) => {
    const body = new RegExp(`^${dict} = \\{([^}]*)\\}`, "m").exec(source)?.[1];
    if (body === undefined) throw new Error(`${dict} not found in addon/__init__.py`);
    return [...body.matchAll(/"(\w+)":/g)].map((m) => m[1]);
  });
}

describe("the bridge to the add-on's Python", () => {
  it("asks only for what Python answers, and Python answers nothing the page never asks", () => {
    expect([...REQUEST_NAMES].sort()).toEqual(pythonNames().sort());
  });

  it("goes through requests.ts alone", () => {
    const callers = readdirSync(path.join(addon, "src"), { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f) && !/(^|[\\/])(bridge|requests)(\.test)?\.ts$/.test(f))
      .filter((f) => /\bpy\b/.test(readFileSync(path.join(addon, "src", f), "utf8").replace(/\/\/.*$/gm, "")));
    expect(callers).toEqual([]);
  });
});
