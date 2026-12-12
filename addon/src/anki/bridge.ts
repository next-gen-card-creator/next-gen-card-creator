// Calls into the add-on's Python (addon/__init__.py). Anki gives its pages pycmd(), which
// passes a string to Python and hands back what the handler returns. Slow handlers (fetching
// a web page) answer later by calling window.__ngccDone with the same id.
// Only requests.ts calls py(): it lists every request with what it sends and gets back.

declare function pycmd(message: string, callback?: (result: unknown) => void): void;

type Reply = { ok: true; value: unknown } | { ok: false; error: string } | { pending: true };

let nextId = 0;
let waiting: Map<number, (reply: Reply) => void> | null = null;

/** Set up on the first request, so this file can be imported where there is no window (tests). */
function answers(): Map<number, (reply: Reply) => void> {
  if (!waiting) {
    const pending = new Map<number, (reply: Reply) => void>();
    (window as unknown as { __ngccDone: (id: number, reply: Reply) => void }).__ngccDone = (id, reply) => {
      pending.get(id)?.(reply);
      pending.delete(id);
    };
    waiting = pending;
  }
  return waiting;
}

export function py<T>(name: string, arg: unknown): Promise<T> {
  const id = ++nextId;
  const pending = answers();
  return new Promise<T>((resolve, reject) => {
    const settle = (reply: Reply) => {
      if ("pending" in reply) return pending.set(id, settle);
      if (reply.ok) resolve(reply.value as T);
      else reject(new Error(reply.error));
    };
    pycmd(JSON.stringify({ id, name, arg }), (reply) => settle(reply as Reply));
  });
}

/** Where this add-on's files are served from, e.g. "/_addons/next_gen_card_creator/". */
export const addonBase = () => location.pathname.replace(/web\/[^/]*$/, "");
