// Runs the add-on's Python checks (addon/tests) with Anki's own packages: `npm run test:addon`.
// They need a Python that sees Anki's app_packages: NGCC_ANKI_PYTHON, or .tools/python, the
// embeddable Python from python.org whose python313._pth lists Anki's app_packages and app folders
// (gitignored; it must be the Python version Anki ships with).

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const python = process.env.NGCC_ANKI_PYTHON ?? path.join(root, ".tools", "python", process.platform === "win32" ? "python.exe" : "bin/python3");
if (!existsSync(python)) {
  console.error(`No Python with Anki's packages at ${python}. Set NGCC_ANKI_PYTHON, or see this script's header.`);
  process.exit(1);
}
const run = spawnSync(python, ["-m", "unittest", "discover", "-s", "addon/tests", "-t", "addon", ...process.argv.slice(2)], {
  cwd: root,
  stdio: "inherit",
});
process.exit(run.status ?? 1);
