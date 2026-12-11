import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { AGENT_IDS, specialistSystem } from "../src/agents.ts";
import type { Draft } from "../src/domain.ts";
import { instagramState, lint } from "../src/instagram.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { draftPreview, palette, TEMPLATE_IDS, templateGallery, visualSpec } from "../src/visual.ts";

const { brain } = JSON.parse(readFileSync(new URL("../brand/kishtara.json", import.meta.url), "utf8"));
const colours = palette(brain)!;
const draft = (over: Partial<Draft> = {}): Draft => ({
  format: "carousel", template: "tutorial", keywords: ["gaps"], hook: "Find the gaps", takeaway: "t", caption: "c", cta: "Save", hashtags: [], creative_brief: "Burgundy arrows", alt_text: "a",
  script: ["Find the gaps", "1. Ask first\n\nA | B\nC | D"].map((on_screen_text) => ({ seconds: 0, visual: "v", voiceover: "", on_screen_text })), ...over,
});

test("the palette is read from the Brand Brain, and is all or nothing", () => {
  assert.deepEqual(colours, { burgundy: "#3A0E0F", ivory: "#FFF7F5", accent: "#641717", charcoal: "#1A1A1A" });
  assert.equal(palette({}), null);
  assert.equal(palette({ brand_guidelines: "Deep burgundy: #3A0E0F" }), null);
});

test("every template gives exact size, colours, fonts, layout and logo placement", () => {
  for (const id of TEMPLATE_IDS) {
    const spec = visualSpec(id, colours, id === "quote_insight" ? 1 : 5);
    assert.ok(spec.includes(id === "reel_cover" ? "1080 × 1920 px" : "1080 × 1350 px"), id);
    for (const part of [colours.burgundy, colours.ivory, colours.accent, "Playfair Display", "Inter", "margins", "**Logo:**", "96 px from the left"]) assert.ok(spec.includes(part), `${id}: ${part}`);
    assert.ok(templateGallery(colours).includes(`class="board`) && templateGallery(colours).includes(id));
  }
});

test("changing a colour in the Brand Brain changes the briefs that already exist", () => {
  const client = new Store(":memory:").createClient("K", brain);
  client.createWeek("2026-12-14");
  client.planWeek("2026-12-14", "s", [{ date: "2026-12-14", kind: "POST", plan: { topic: "t", pillar: "p", goal: "saves", angle: "", takeaway: "", relevance: "" } }]);
  const id = client.listContent()[0]!.id;
  assert.equal(instagramState(client).items[0]!.visual_spec, null);
  client.updateContent(id, "copywriter", "content.drafted", { draft: draft() });
  assert.match(instagramState(client).items[0]!.visual_spec!, /#3A0E0F/);
  client.updateBrain({ brand_guidelines: brain.brand_guidelines.replace("#3A0E0F", "#400000") }, "user");
  assert.match(instagramState(client).items[0]!.visual_spec!, /#400000/);
});

test("drafts outside the visual identity are caught", () => {
  assert.deepEqual(lint("POST", draft(), "", colours), []);
  assert.match(lint("POST", draft({ template: "reel_cover" }), "", colours).join(), /does not fit a feed post/);
  assert.match(lint("POST", draft({ creative_brief: "Use #00FF00" }), "", colours).join(), /#00FF00, which is not a brand colour/);
  assert.deepEqual(lint("POST", draft({ creative_brief: "Use #3a0e0f" }), "", colours), []);
  assert.match(lint("POST", draft({ creative_brief: "White background" }), "", colours).join(), /Use burgundy, ivory or charcoal/);
});

test("all agents are told to use the Brand Brain's visual identity", () => {
  for (const id of AGENT_IDS) assert.match(specialistSystem(id), /must follow the brand guidelines and visual identity/);
});

test("previews escape text and lay out keywords, numbers and comparisons", () => {
  const html = draftPreview(draft({ script: [{ seconds: 0, visual: "", voiceover: "", on_screen_text: "<script>alert(1)</script> gaps & more" }, ...draft().script.slice(1)] }), colours);
  assert.ok(!html.includes("<script>"));
  assert.match(html, /<em>gaps<\/em> &#38; more/);
  assert.match(html, /class="number">1</);
  assert.match(html, /<th>A<\/th>.*<td>C<\/td>/);
});

test("the server shows only previews and listed brand files", async () => {
  const store = new Store(":memory:");
  const client = store.createClient("K", brain), other = store.createClient("Other");
  const app = createApp(store, async () => { throw new Error("no model"); }).listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  const get = (path: string) => fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}${path}`);
  const gallery = await get(`/visuals/${client.id}/templates`);
  assert.equal(gallery.status, 200);
  assert.match(gallery.headers.get("content-security-policy")!, /default-src 'none'/);
  assert.equal((await get(`/visuals/${other.id}/templates`)).status, 409);
  assert.equal((await get("/brand/logo-mark.png")).headers.get("content-type"), "image/png");
  for (const path of ["/brand/kishtara.json", "/brand/%2e%2e/package.json", "/brand/constructor", `/visuals/${client.id}/nope`]) assert.equal((await get(path)).status, 404, path);
  app.close();
});
