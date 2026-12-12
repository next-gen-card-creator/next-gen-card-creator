// Where the add-on leaves its pointer file for the Claude Desktop extension (mcp/server.ts): the same
// place on every computer. addon/pointer.py works out the same folder; addon/tests/cases.json keeps
// the two in step.

import path from "node:path";

export function pointerFolder(platform: string, env: Record<string, string | undefined>, home: string): string {
  if (platform === "win32") return path.win32.join(env.APPDATA || path.win32.join(home, "AppData", "Roaming"), "next-gen-card-creator");
  if (platform === "darwin") return path.posix.join(home, "Library", "Application Support", "next-gen-card-creator");
  return path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(home, ".config"), "next-gen-card-creator");
}
