import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { deleteFile, deleteFolder, getFile, getText, putFile, setStore, type Store } from "./store";
import { diskStore } from "./store-disk";
import { memoryStore } from "./store-memory";

const folder = mkdtempSync(path.join(tmpdir(), "ngcc-store-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

// Every store behaves the same through lib/store.ts. (Blob needs a token, and the add-on's needs Anki.)
const stores: [string, () => Store][] = [
  ["memory", memoryStore],
  [
    "disk",
    () => {
      const root = mkdtempSync(path.join(folder, "run-"));
      return diskStore(() => root);
    },
  ],
];

describe.each(stores)("the %s store", (_name, make) => {
  beforeEach(() => setStore(make()));
  const id = "6433ee14-7fc3-437d-ac32-3943806ce264";

  it("gives back what was put, as bytes or text", async () => {
    await putFile(`jobs/${id}/job.json`, '{"name":"ACS"}', "application/json");
    await putFile(`jobs/${id}/slide-0.png`, new Uint8Array([137, 80, 78, 71]));
    expect(await getText(`jobs/${id}/job.json`)).toBe('{"name":"ACS"}');
    expect([...(await getFile(`jobs/${id}/slide-0.png`))!]).toEqual([137, 80, 78, 71]);
  });

  it("has nothing for a file never put or since deleted", async () => {
    expect(await getFile(`jobs/${id}/draft.json`)).toBeNull();
    await putFile(`jobs/${id}/draft.json`, "{}");
    await deleteFile(`jobs/${id}/draft.json`);
    expect(await getText(`jobs/${id}/draft.json`)).toBeNull();
    await deleteFile(`jobs/${id}/draft.json`); // twice is fine
  });

  it("deletes one lecture's folder and nothing beside it", async () => {
    const other = "0b5c7d38-0f1e-4b8e-9a51-2a4e0d3b9c11";
    await putFile(`jobs/${id}/job.json`, "a");
    await putFile(`jobs/${id}/pic-1-0.jpg`, "b");
    await putFile(`jobs/${other}/job.json`, "c");
    await deleteFolder(`jobs/${id}`);
    expect(await getFile(`jobs/${id}/job.json`)).toBeNull();
    expect(await getFile(`jobs/${id}/pic-1-0.jpg`)).toBeNull();
    expect(await getText(`jobs/${other}/job.json`)).toBe("c");
  });

  it("refuses keys that step outside the store", async () => {
    for (const bad of ["jobs/../secret", "jobs//x", "./jobs/x", "jobs/x/"]) {
      await expect(putFile(bad, "x")).rejects.toThrow("Bad storage key");
      await expect(getFile(bad)).rejects.toThrow("Bad storage key");
    }
  });
});

describe("the disk store", () => {
  it("asks for its folder again for every file", async () => {
    let root = path.join(folder, "first");
    setStore(diskStore(() => root));
    await putFile("jobs/a/job.json", "1");
    root = path.join(folder, "second");
    expect(await getFile("jobs/a/job.json")).toBeNull();
    await putFile("jobs/a/job.json", "2");
    root = path.join(folder, "first");
    expect(await getText("jobs/a/job.json")).toBe("1");
  });
});
