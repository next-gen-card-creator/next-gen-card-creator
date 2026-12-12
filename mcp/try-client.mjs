// Plays Claude's part against mcp/server.ts, with placeholder cards (no AI), to check the tool and
// Card Creator's "Make cards with Claude" screens:  node mcp/try-client.mjs <lecture id> [pause ms]
// Works for lecture slides and question sets. The lecture must have been sent from Card Creator (its claude-request.json exists).
// NGCC_MCP_ENTRY=<path to a bundled server .mjs> tries the built extension instead of the source.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const [lecture, pauseMs = "1500"] = process.argv.slice(2);
const pause = () => new Promise((r) => setTimeout(r, Number(pauseMs)));
const transport = new StdioClientTransport({
  command: "node",
  args: process.env.NGCC_MCP_ENTRY
    ? [process.env.NGCC_MCP_ENTRY]
    : [path.join(root, "node_modules/tsx/dist/cli.mjs"), path.join(root, "mcp/server.ts")],
  stderr: "inherit",
  env: { ...process.env },
});
const client = new Client({ name: "try", version: "0" });
await client.connect(transport);
console.log("tools:", (await client.listTools()).tools.map((t) => t.name).join(", "));

let r = await client.callTool({ name: "next_step", arguments: { lecture_id: lecture, model: "test client" } });
if (r.isError) throw new Error(r.content[0].text);
console.log("start:", r.content[0].text.split("\n")[0]);
if (r.content[0].text.startsWith("Question set:")) {
  // A question set: all the cards in one call, one of them breaking a rule, then the fix.
  await pause();
  const card = (n, text) => ({ question: `Question ${n}?`, text, why: "", priority: "important", source: "own knowledge", fromReading: false });
  r = await client.callTool({ name: "next_step", arguments: { lecture_id: lecture, keyPoints: ["A key point."], questionCards: [card(1, "<b>Answer one</b> is {{c1::placeholder}}."), card(2, "Answer two has no blanks.")] } });
  console.log("cards:", r.content[0].text.split("\n")[0]);
  r = await client.callTool({ name: "next_step", arguments: { lecture_id: lecture, questionCards: [card(2, "<b>Answer two</b> is {{c1::fixed}}.")] } });
  console.log("end:", r.content.at(-1).text);
  await client.close();
  process.exit(0);
}
for (;;) {
  const slides = r.content.filter((c) => c.type === "text" && /^Slide \d+:/.test(c.text)).map((c) => Number(c.text.match(/^Slide (\d+)/)[1]));
  if (!slides.length) break;
  await pause();
  // One placeholder card per slide shown, so the counts move.
  const cards = slides.map((n) => ({ slide: n, text: `<b>Slide ${n}</b> is about {{c1::placeholder}}.`, why: "", priority: "important" }));
  r = await client.callTool({ name: "next_step", arguments: { lecture_id: lecture, keyPoints: [`Slides ${slides.join(", ")}.`], cards, imageCards: [] } });
  if (r.isError) throw new Error(r.content[0].text);
  console.log(`slides ${slides.join(",")}:`, r.content[0].text.split("\n")[0]);
}
console.log("end:", r.content.at(-1).text);
await client.close();
