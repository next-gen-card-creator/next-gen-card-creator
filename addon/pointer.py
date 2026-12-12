# Where the Claude Desktop extension (mcp/server.ts) finds Card Creator's lectures: a pointer file
# in the same place on every computer. lib/pointer.ts works out the same folder; addon/tests/cases.json
# keeps the two in step.

import ntpath
import posixpath


def pointer_folder(platform: str, env, home: str) -> str:
    if platform == "win32":
        return ntpath.join(env.get("APPDATA") or ntpath.join(home, "AppData", "Roaming"), "next-gen-card-creator")
    if platform == "darwin":
        return posixpath.join(home, "Library", "Application Support", "next-gen-card-creator")
    return posixpath.join(env.get("XDG_CONFIG_HOME") or posixpath.join(home, ".config"), "next-gen-card-creator")
