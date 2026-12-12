// The add-on's page: the same card maker as the website, with app/backend.ts swapped for
// addon/src/anki/backend.ts when this is bundled (scripts/build-addon.mjs).

import { createRoot } from "react-dom/client";
import Home from "../../app/page";
import "../../app/globals.css";
import { ask } from "./anki/requests";

// Links to other sites (Google AI Studio, readings) open in the normal browser.
document.addEventListener("click", (e) => {
  const link = (e.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
  if (!link || !/^https?:/.test(link.href) || new URL(link.href).origin === location.origin) return;
  e.preventDefault();
  void ask("openLink", link.href);
});

const root = document.getElementById("root")!;

/** A crash says what went wrong (for the student to report) and offers a reload, instead of leaving the window blank. */
function showCrash(error: unknown, componentStack = "") {
  // A stack starts with the error's own name and message.
  const detail = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);
  const box = document.createElement("section");
  box.className = "crash";
  box.innerHTML =
    "<h2>Something went wrong in Card Creator</h2>" +
    "<p>Cards are saved as you go, so reloading loses at most your last change. If it happens again, please report this message on GitHub (Source code, under the upload box):</p>" +
    "<pre></pre><button class='primary'>Reload</button>";
  box.querySelector("pre")!.textContent = detail + componentStack;
  box.querySelector("button")!.addEventListener("click", () => location.reload());
  // After React has taken its own elements away.
  setTimeout(() => root.replaceChildren(box));
}

createRoot(root, { onUncaughtError: (error, info) => showCrash(error, info.componentStack) }).render(<Home />);
