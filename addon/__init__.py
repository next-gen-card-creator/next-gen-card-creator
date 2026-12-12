# Next-gen Card Creator as an Anki add-on.
# Copyright (C) 2026 the Next-gen Card Creator developers. Licensed under the GNU Affero General Public License v3 or
# later, with the additional terms in NOTICE. Source: https://github.com/next-gen-card-creator/next-gen-card-creator
#
# The card maker itself is a web page (built into web/ by scripts/build-addon.mjs) shown in an
# Anki window. It writes cards, defines terms and reads PDFs on its own; this file opens the
# window and does what needs Anki or the computer: files, the collection (cards.py reads it and
# adds the cards), the Gemini key, fetching readings, opening links and Claude Desktop.
#
# The page sends pycmd('{"id": 1, "name": "getFile", "arg": ...}') and gets back
# {"ok": true, "value": ...} or {"ok": false, "error": "..."}. Slow requests answer
# {"pending": true} at once and the result later, through window.__ngccDone(id, reply).

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request

import aqt
from aqt import gui_hooks, mw
from aqt.operations import CollectionOp
from aqt.qt import QDesktopServices, QDialog, QAction, Qt, QTimer, QUrl, QVBoxLayout
from aqt.utils import askUser, openLink
from aqt.webview import AnkiWebView

from . import cards
from .pointer import pointer_folder

ADDON = mw.addonManager.addonFromModule(__name__)
USER_FILES = os.path.join(os.path.dirname(__file__), "user_files")

# Anki's media server only hands out add-on files that match this: the page, and the
# slide pictures and card pictures it shows.
mw.addonManager.setWebExports(
    __name__, r"(web/.*\.(html|js|css|wasm|png|svg)|user_files/jobs/[0-9a-f-]{36}/[\w.-]+\.(png|jpg|webp|gif))$"
)

# Storage keys look like "jobs/<id>/draft.json" (lib/jobs.ts).
STORE_KEY = re.compile(r"^jobs/[0-9a-f-]{36}(/[\w.-]+)?$")
MAX_FETCH = 30 * 1024 * 1024


def failure(e: Exception) -> str:
    return f"{type(e).__name__}: {e}"


def config() -> dict:
    return mw.addonManager.getConfig(__name__) or {}


def store_path(key: str) -> str:
    if not isinstance(key, str) or not STORE_KEY.match(key) or ".." in key:
        raise ValueError("Bad storage key")
    return os.path.join(USER_FILES, *key.split("/"))


def put_file(arg):
    path = store_path(arg["key"])
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(base64.b64decode(arg["data"]))


def get_file(key):
    path = store_path(key)
    if not os.path.isfile(path):
        return None
    with open(path, "rb") as f:
        return base64.b64encode(f.read()).decode("ascii")


def delete_file(key):
    path = store_path(key)
    if os.path.isfile(path):
        os.remove(path)


def delete_folder(key):
    shutil.rmtree(store_path(key), ignore_errors=True)


def collection(_arg):
    return cards.read_collection(mw.col)


def add_media(key):
    """Copies a slide or card picture into Anki's media folder; returns the name it has there."""
    with open(store_path(key), "rb") as f:
        data = f.read()
    return cards.add_media(mw.col, data, key.rsplit(".", 1)[-1])


LAST_JOB = os.path.join(USER_FILES, "last_job.txt")
JOB_ID = re.compile(r"^[0-9a-f-]{36}$")


def remember_job(url: QUrl) -> None:
    """The page keeps the open lecture in its address (?job=<id>); the window reopens on it, so
    closing the window by mistake loses nothing. "New lecture" clears it."""
    if not url.path().endswith("/web/index.html"):
        return  # the window emptying as it closes, not the page moving on
    found = re.search(r"(?:^|&)job=([0-9a-f-]{36})", url.query())
    try:
        if found:
            os.makedirs(USER_FILES, exist_ok=True)
            with open(LAST_JOB, "w", encoding="utf-8") as f:
                f.write(found.group(1))
        elif os.path.isfile(LAST_JOB):
            os.remove(LAST_JOB)
    except OSError:
        pass  # only a convenience


def last_job() -> str:
    try:
        with open(LAST_JOB, encoding="utf-8") as f:
            job = f.read().strip()
    except OSError:
        return ""
    return job if JOB_ID.match(job) and os.path.isdir(store_path(f"jobs/{job}")) else ""


def get_key(_arg):
    """The user's Google AI Studio (Gemini) key, or ""."""
    return config().get("gemini_key") or ""


def set_key(arg):
    """Saves the Gemini key ("" removes it). An OpenRouter key from an older version goes: it no longer works."""
    conf = config()
    conf.pop("openrouter_key", None)
    conf["gemini_key"] = (arg.get("key") or "").strip()
    mw.addonManager.writeConfig(__name__, conf)


AI_CHOICES = ("gemini", "claude")


def get_choice(_arg):
    """The AI chosen last time ("gemini" or "claude"), or None before the first choice."""
    choice = config().get("ai")
    return choice if choice in AI_CHOICES else None


def set_choice(choice):
    if choice not in AI_CHOICES:
        raise ValueError("Unknown AI")
    conf = config()
    conf["ai"] = choice
    mw.addonManager.writeConfig(__name__, conf)


def fetch_url(url):
    """Runs in the background: a reading's page or PDF, as the page's fetchPage() expects it."""
    if not re.match(r"^https?://", url or ""):
        raise ValueError("Not a web address")
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/140.0 Safari/537.36",
            "Accept": "text/html,application/pdf;q=0.9,*/*;q=0.8",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as res:
            data = res.read(MAX_FETCH)
            status, content_type, final_url = res.status, res.headers.get("Content-Type", ""), res.geturl()
    except urllib.error.HTTPError as e:
        data, status, content_type, final_url = b"", e.code, "", url
    return {
        "status": status,
        "contentType": content_type,
        "url": final_url,
        "data": base64.b64encode(data).decode("ascii"),
    }


def open_link(url):
    if re.match(r"^https?://", url or ""):
        openLink(url)


# Making cards in Claude Desktop (lib/claude.ts): the extension there (mcp/server.ts) finds the
# lectures through this pointer file, in the same place on every computer.
def pointer_dir() -> str:
    return pointer_folder(sys.platform, os.environ, os.path.expanduser("~"))


def write_pointer() -> None:
    try:
        os.makedirs(pointer_dir(), exist_ok=True)
        with open(os.path.join(pointer_dir(), "anki.json"), "w", encoding="utf-8") as f:
            json.dump({"userFiles": USER_FILES}, f)
    except OSError:
        pass  # Claude Desktop then says Card Creator hasn't been opened; Gemini still works


def windows_app_for(name: str, protocol: bool = False) -> str:
    """The name of the program Windows opens a file type (".mcpb") or link ("claude") with, or "".
    Asks Windows itself: the Microsoft Store version of Claude registers its claude: links through
    its package, not under HKEY_CLASSES_ROOT, so the registry alone misses it."""
    import ctypes
    from ctypes import wintypes

    # IGNOREUNKNOWN: a type no program claims answers nothing, not Windows' own "Pick an app".
    ASSOCF_INIT_IGNOREUNKNOWN, ASSOCF_IS_PROTOCOL, ASSOCSTR_FRIENDLYAPPNAME = 0x400, 0x1000, 4
    query = ctypes.windll.shlwapi.AssocQueryStringW
    query.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    size = wintypes.DWORD(260)
    found = ctypes.create_unicode_buffer(size.value)
    if query(ASSOCF_INIT_IGNOREUNKNOWN | (ASSOCF_IS_PROTOCOL if protocol else 0), ASSOCSTR_FRIENDLYAPPNAME, name, None, found, ctypes.byref(size)) != 0:
        return ""
    return found.value


def claude_installed(_arg) -> bool:
    """Whether Claude Desktop is installed: a program is set to open claude:// links."""
    if sys.platform == "win32":
        # Claude itself, not a leftover or borrowed handler.
        return "claude" in windows_app_for("claude", protocol=True).lower()
    if sys.platform == "darwin":
        return any(os.path.isdir(os.path.expanduser(p)) for p in ("/Applications/Claude.app", "~/Applications/Claude.app"))
    return bool(shutil.which("claude-desktop"))


def open_claude(url) -> bool:
    """Opens Claude Desktop on a new chat with Card Creator's message filled in (never sent by itself)."""
    if not (url or "").startswith("claude://claude.ai/new?q="):
        raise ValueError("Not a Claude Desktop link")
    return QDesktopServices.openUrl(QUrl(url))


# The Claude Desktop extension, built by scripts/build-mcpb.mjs and shipped inside the add-on.
EXTENSION = os.path.join(os.path.dirname(__file__), "claude", "next-gen-card-creator.mcpb")


def claude_program() -> str:
    """Claude Desktop's own program on Windows, or "" if it can't be found."""
    local = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
    for path in (
        os.path.join(local, "Microsoft", "WindowsApps", "claude-desktop.exe"),  # the Microsoft Store version
        os.path.join(local, "AnthropicClaude", "claude.exe"),  # the older direct download
    ):
        if os.path.exists(path):
            return path
    return ""


def install_claude_extension(_arg) -> str:
    """Hands the extension file to Claude Desktop, which shows its own Install box for it. Where
    that can't be done, picks the file out in its folder instead, for Claude's Extensions settings.
    Answers "opened", "shown" or "missing"."""
    if not os.path.isfile(EXTENSION):
        return "missing"
    try:
        if sys.platform == "win32" and claude_program():
            # Claude Desktop treats an extension file on its command line as "install this". The
            # Microsoft Store version claims no file types, so opening the file alone wouldn't reach it.
            subprocess.Popen([claude_program(), EXTENSION])
            return "opened"
        if sys.platform == "darwin":
            subprocess.Popen(["open", "-a", "Claude", EXTENSION])
            return "opened"
    except OSError:
        pass
    if (sys.platform != "win32" or windows_app_for(".mcpb")) and QDesktopServices.openUrl(QUrl.fromLocalFile(EXTENSION)):
        return "opened"
    show_claude_extension(None)
    return "shown"


def claude_connected(_arg) -> bool:
    """Whether the extension has run in Claude Desktop: it leaves this file when Claude starts it
    (mcp/server.ts), so the setup steps can tick themselves off."""
    return os.path.isfile(os.path.join(USER_FILES, "claude-connected.json"))


def show_claude_extension(_arg) -> None:
    """Opens the folder with the extension file in it, the file picked out on Windows."""
    if sys.platform == "win32":
        subprocess.Popen(["explorer", "/select,", os.path.normpath(EXTENSION)])
    else:
        QDesktopServices.openUrl(QUrl.fromLocalFile(os.path.dirname(EXTENSION)))


HANDLERS = {
    "putFile": put_file,
    "getFile": get_file,
    "deleteFile": delete_file,
    "deleteFolder": delete_folder,
    "collection": collection,
    "addMedia": add_media,
    "getKey": get_key,
    "setKey": set_key,
    "getChoice": get_choice,
    "setChoice": set_choice,
    "openLink": open_link,
    "claudeInstalled": claude_installed,
    "openClaude": open_claude,
    "installClaudeExtension": install_claude_extension,
    "claudeConnected": claude_connected,
    "showClaudeExtension": show_claude_extension,
}
BACKGROUND = {"fetchUrl": fetch_url}
# Collection changes: run as Anki operations, so they can be undone and Anki's screens refresh.
OPS = {"addNotes": cards.add_notes, "undoAdd": cards.undo_add}


DIALOG = "NextGenCardCreator"


class CreatorWindow(QDialog):
    def __init__(self) -> None:
        # A window of its own, like Anki's Browser: its own taskbar button, minimise and
        # maximise, and Anki's main window can come in front of it while cards are written.
        super().__init__(None, Qt.WindowType.Window)
        self.setWindowFlags(
            self.windowFlags() | Qt.WindowType.WindowMinMaxButtonsHint | Qt.WindowType.WindowCloseButtonHint
        )
        self.setWindowTitle("Next-gen Card Creator")
        self.resize(1280, 860)
        self.web = AnkiWebView(parent=self, title="next_gen_card_creator")
        self.web.set_bridge_command(self.on_bridge, self)
        # Otherwise Anki hands any page it didn't make itself to the system browser.
        self.web.set_open_links_externally(False)
        layout = QVBoxLayout()
        layout.setContentsMargins(0, 0, 0, 0)
        layout.addWidget(self.web)
        self.setLayout(layout)
        self.closing = False
        port = mw.mediaServer.getPort()
        job = last_job()
        self.web.load(QUrl(f"http://127.0.0.1:{port}/_addons/{ADDON}/web/index.html" + (f"?job={job}" if job else "")))
        self.web.urlChanged.connect(remember_job)

    def on_bridge(self, message: str):
        try:
            request = json.loads(message)
        except ValueError:
            return None  # not one of ours
        name, arg, req_id = request.get("name"), request.get("arg"), request.get("id")
        if name in BACKGROUND:
            mw.taskman.run_in_background(
                lambda: BACKGROUND[name](arg), lambda future: self.answer_later(req_id, future)
            )
            return {"pending": True}
        if name in OPS:
            self.run_op(req_id, OPS[name], arg)
            return {"pending": True}
        handler = HANDLERS.get(name)
        if not handler:
            return {"ok": False, "error": f"Unknown request: {name}"}
        try:
            return {"ok": True, "value": handler(arg)}
        except Exception as e:
            return {"ok": False, "error": failure(e)}

    def run_op(self, req_id, fn, arg) -> None:
        result = {}

        def op(col):
            changes, result["value"] = fn(col, arg)
            return changes

        (
            CollectionOp(parent=self, op=op)
            .success(lambda _: self.answer(req_id, {"ok": True, "value": result["value"]}))
            .failure(lambda e: self.answer(req_id, {"ok": False, "error": failure(e)}))
            .run_in_background()
        )

    def answer_later(self, req_id, future) -> None:
        try:
            reply = {"ok": True, "value": future.result()}
        except Exception as e:
            reply = {"ok": False, "error": failure(e)}
        self.answer(req_id, reply)

    def answer(self, req_id, reply) -> None:
        self.web.eval(f"window.__ngccDone({json.dumps(req_id)}, {json.dumps(reply)})")

    def keyPressEvent(self, event) -> None:
        # Esc belongs to the page (it closes the crop box); it shouldn't close the whole window.
        if event.key() != Qt.Key.Key_Escape:
            super().keyPressEvent(event)

    def reject(self) -> None:
        """The window's X."""
        self.close_then(None)

    def closeWithCallback(self, callback) -> None:
        """Anki closing the profile (aqt.dialogs.closeAll)."""
        self.close_then(callback)

    def close_then(self, callback) -> None:
        """Cards being written live only in the page, so ask first then; a lecture under
        review is saved already and reopens next time."""
        if self.closing:
            return
        self.closing = True
        answered = []

        def decide(working) -> None:
            if answered:
                return
            answered.append(True)
            if working and not askUser(
                "Cards are still being written. Close anyway? The cards written so far will be lost.",
                parent=self,
                title="Next-gen Card Creator",
            ):
                self.closing = False
                return
            remember_job(self.web.url())
            self.web.cleanup()
            super(CreatorWindow, self).reject()
            aqt.dialogs.markClosed(DIALOG)
            if callback:
                callback()

        self.web.evalWithCallback("!!window.__ngccWorking", decide)
        # A page that never answers mustn't keep the window open.
        QTimer.singleShot(2000, lambda: decide(False))


def create_window() -> CreatorWindow:
    window = CreatorWindow()
    window.show()
    return window


# Registered with Anki, so opening it again brings the window back (even from minimised), and
# Anki closes it before closing the profile.
aqt.dialogs.register_dialog(DIALOG, create_window)


def open_window() -> None:
    aqt.dialogs.open(DIALOG)


action = QAction("Next-gen Card Creator", mw)
action.triggered.connect(open_window)
mw.form.menuTools.addAction(action)


def add_toolbar_link(links, toolbar) -> None:
    """A "Card Creator" link in Anki's top bar, next to Decks, Add, Browse…"""
    links.append(
        toolbar.create_link(
            "next_gen_card_creator",
            "Card Creator",
            open_window,
            tip="Open Next-gen Card Creator: lecture slides to cloze cards",
            id="next_gen_card_creator",
        )
    )


gui_hooks.top_toolbar_did_init_links.append(add_toolbar_link)

# For automated checks: open the window as soon as Anki has loaded the profile.
if os.environ.get("NGCC_OPEN_ON_START"):
    gui_hooks.profile_did_open.append(open_window)

write_pointer()
