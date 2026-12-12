import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeArgs, claudeCodeEnv, parseOutput, transcript } from "../src/claude-code.ts";
import { CMO_TOOL_NAMES } from "../src/cmo.ts";
import { actOnContent, addDays, ContentAction, lint, parsePillars, performance, pillarSlots, runWeek, startWeek } from "../src/instagram.ts";
import { feedToStrategist, runReport, startReport } from "../src/growth.ts";
import { strictTool, type Llm } from "../src/llm.ts";
import { Store } from "../src/store.ts";
import { SpecialistResult, type Draft } from "../src/domain.ts";

const START = "2026-12-14";
const METRICS = { reach: 200, views: 300, likes: 10, comments: 2, saves: 5, shares: 3, follows: 4 };
const draftOf = (over: Partial<Draft> = {}): Draft => ({ format: "single_image", template: over.format === "reel" ? "reel_cover" : "quote_insight", keywords: ["Hook"], hook: "Hook", script: [{ seconds: 3, visual: "v", voiceover: "Hook", on_screen_text: "Hook" }, { seconds: 22, visual: "v", voiceover: "words here", on_screen_text: "t" }], takeaway: "Do it", caption: "Caption", cta: "Follow", hashtags: ["#ai"], creative_brief: "b", alt_text: "a", ...over });
const PILLARS = "AI agents: 30%\nTutorials: 25%\nGrowth: 20%\nBuild-in-Public: 15%\nFuture: 10%";
const idea = (slot: string) => ({ slot, topic: `Topic ${slot}`, goal: "follows", angle: "x", takeaway: "y", relevance: "z" });

/** Answers like each specialist. `change` can alter or replace the data an agent returns. */
function fakeAgents(change: (agent: string, data: any, inputs: any) => any = (_, d) => d) {
  const calls: { agent: string; inputs: any }[] = [];
  const llm: Llm = async (r) => {
    const agent = r.system.match(/You are the (.+?) in KISHTARA/)![1]!;
    const { task } = JSON.parse((r.messages[0]!.content as string).split("\n\n").slice(1).join("\n\n"));
    const inputs = JSON.parse(task.required_inputs);
    calls.push({ agent, inputs });
    const data: any = {
      "Marketing Strategist": () => ({ strategy: "Be useful", ideas: (inputs.slots ?? inputs.rejected).map((s: any) => idea(s.slot)) }),
      Copywriter: () => ({ drafts: inputs.items.map((i: any) => ({ id: i.id, draft: draftOf() })) }),
      "Video Producer": () => ({ drafts: inputs.items.map((i: any) => ({ id: i.id, draft: draftOf({ format: "reel" }) })) }),
      "Brand Guardian": () => inputs.topics ? { checks: inputs.topics.map((t: any) => ({ slot: t.slot, belongs: true, problem: "" })) } : ({ reviews: inputs.items.map((i: any) => ({ id: i.id, verdict: "pass", findings: "" })) }),
      "Growth Intelligence Agent": () => ({ executive_summary: "Keep Reels", what_worked: [{ finding: "The Reel was saved", evidence: "5 saves" }], what_did_not_work: [], hypotheses: ["People save how-tos"], experiments: [], topics: ["Agent handoffs"], hooks: ["Stop doing X"], priorities: ["More Reels"], strategist_recommendations: [{ text: "Make two Reels a week tutorials", major: false }, { text: "Drop the Future pillar", major: true }], data_limits: ["One Reel only"] }),
    }[agent]!();
    const input = { status: "COMPLETED", output: "Done", evidence: [], issues: [], recommendations: [], next_action: "", data: change(agent, data, inputs) };
    return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "x", name: "submit_result", input }], usage: { input_tokens: 1, output_tokens: 1 }, container: null } as any;
  };
  return { llm, calls };
}
function setup() {
  const store = new Store(":memory:");
  const client = store.createClient("KISHTARA", { products_services: "a", objectives: "b", target_audience: "c", brand_voice: "d", positioning: "e", content_pillars: PILLARS });
  const week = async (llm: Llm) => {
    startWeek(client, START);
    await runWeek(llm, client, START);
    return client.listProjects().find((p) => p.id === client.week(START)!.project_id)!;
  };
  return { store, client, week };
}
const statuses = (c: ReturnType<typeof setup>["client"]) => c.listContent().map((i) => i.status);

test("a week becomes one post and one Reel per day in the approval queue, in 5 calls", async () => {
  const { client, week } = setup();
  const { llm, calls } = fakeAgents();
  assert.equal((await week(llm)).status, "IDLE");
  const items = client.listContent();
  assert.equal(items.length, 14);
  for (let d = 0; d < 7; d++) assert.deepEqual(items.filter((i) => i.date === addDays(START, d)).map((i) => i.kind).sort(), ["POST", "REEL"]);
  assert.ok(items.every((i) => i.status === "AWAITING_APPROVAL" && i.draft && i.review === "Passed"));
  assert.equal(calls.length, 5);
});

test("planning needs the essential Brand Brain facts and refuses overlapping weeks", async () => {
  const { store, client, week } = setup();
  assert.throws(() => startWeek(store.createClient("Empty"), START), /Target audience, Brand positioning, Content pillars.*, Brand voice/);
  await week(fakeAgents().llm);
  assert.throws(() => startWeek(client, addDays(START, 3)), /already covers/);
  startWeek(client, addDays(START, 7));
});

test("failed checks get one revision, then a person sees what is still wrong", async () => {
  const { client, week } = setup();
  const tooMany = ["#a", "#b", "#c", "#d", "#e", "#f"];
  const { llm, calls } = fakeAgents((agent, data, inputs) => {
    if (agent === "Copywriter") data.drafts[0].draft.hashtags = tooMany; // never fixed
    if (agent === "Brand Guardian" && inputs.items?.length === 14) data.reviews.at(-1).verdict = "revise"; // fixed after feedback
    return data;
  });
  await week(llm);
  assert.deepEqual(new Set(statuses(client)), new Set(["AWAITING_APPROVAL"]));
  assert.equal(client.listContent().filter((i) => i.review?.startsWith("Open problems: There are 6 hashtags")).length, 1);
  assert.equal(calls.length, 8);
  assert.equal(calls.at(-1)!.inputs.items.length, 2, "only changed items are checked again");
});

test("a failure keeps finished work, and continuing does only what is left", async () => {
  const { client, week } = setup();
  const broken = fakeAgents((agent, data) => (agent === "Video Producer" ? { drafts: data.drafts.slice(0, 5) } : data));
  const project = await week(broken.llm);
  assert.equal(project.status, "FAILED");
  assert.match(project.error!, /2 draft/);
  const { llm, calls } = fakeAgents();
  assert.equal((await week(llm)).status, "IDLE");
  assert.deepEqual(calls.map((c) => [c.agent, c.inputs.items.length]), [["Video Producer", 2], ["Brand Guardian", 14]]);
});

test("nothing is published without approval, and a rejection is rewritten with your note", async () => {
  const { client, week } = setup();
  await week(fakeAgents().llm);
  const [a, b] = client.listContent();
  const published = { action: "published", published_on: START, permalink: "" } as const;
  assert.throws(() => actOnContent(client, a!.id, published), /awaiting approval/);
  assert.throws(() => actOnContent(client, a!.id, { action: "metrics", metrics: METRICS }), /not possible/);
  actOnContent(client, a!.id, { action: "approve" });
  assert.throws(() => actOnContent(client, a!.id, { action: "edit_caption", caption: "Sneaky" }), /not possible/);
  actOnContent(client, a!.id, published);
  actOnContent(client, b!.id, { action: "reject", note: "Too salesy" });

  const { llm, calls } = fakeAgents();
  await week(llm);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.inputs.items[0].feedback, "Too salesy");
  assert.equal(client.contentItem(a!.id).status, "PUBLISHED");
  assert.equal(client.contentItem(b!.id).status, "AWAITING_APPROVAL");
  assert.ok(!CMO_TOOL_NAMES.some((t) => /content|publish|approv/.test(t)));
  assert.equal(ContentAction.safeParse({ ...published, permalink: "javascript:alert(1)" }).success, false);
  assert.equal(ContentAction.safeParse({ ...published, permalink: "https://www.instagram.com/p/x/" }).success, true);
});

test("a caption with unfilled blanks cannot be approved", async () => {
  const { client, week } = setup();
  await week(fakeAgents((agent, d) => (agent === "Copywriter" ? (d.drafts.forEach((x: any) => (x.draft.caption = "We have {{count}} followers. Try: I help [who]")), d) : d)).llm);
  const post = client.listContent().find((i) => i.kind === "POST")!;
  assert.throws(() => actOnContent(client, post.id, { action: "approve" }), /Fill in \{\{count\}\} in/);
  actOnContent(client, post.id, { action: "edit_caption", caption: "We have 12 followers. Try: I help [who]" });
  actOnContent(client, post.id, { action: "approve" });
  assert.equal(client.contentItem(post.id).status, "APPROVED");
});

test("growth numbers are calculated from entries, and reports need data", async () => {
  const { client, week } = setup();
  await week(fakeAgents().llm);
  assert.throws(() => startReport(client, { start: "2026-12-14", end: "2026-12-20" }), /no data/);
  const reel = client.listContent().find((i) => i.kind === "REEL")!;
  actOnContent(client, reel.id, { action: "approve" });
  actOnContent(client, reel.id, { action: "published", published_on: START, permalink: "" });
  actOnContent(client, reel.id, { action: "metrics", metrics: METRICS });
  client.recordFollowers("2026-12-01", 100);
  client.recordFollowers("2026-12-09", 130);
  client.recordFollowers("2026-12-15", 160);
  const p = performance(client);
  assert.deepEqual(p.by_format, [{ name: "Reels", items: 1, average_reach: 200, engagement_rate_percent: 10, saves_and_shares: 8, follows: 4 }]);
  assert.deepEqual(p.followers_change_over_last_week_or_more, { since: "2026-12-01", change: 60 });

  const { llm, calls } = fakeAgents();
  await runReport(llm, client, startReport(client, { start: "2026-12-14", end: "2026-12-20" }));
  const report = client.listReports()[0]!;
  assert.equal(report.status, "DRAFT");
  assert.match(report.text, /## Executive summary \(AI\)\n\nKeep Reels/);
  assert.match(report.text, /Drop the Future pillar \*\*\(major change: needs your approval\)\*\*/);
  assert.equal(report.data.facts.entered_by_hand.length, 1);

  // Nothing reaches the Strategist until a person releases it, and a major change only if approved.
  startWeek(client, addDays(START, 7));
  await runWeek(llm, client, addDays(START, 7));
  assert.equal(calls.find((c) => c.agent === "Marketing Strategist")!.inputs.growth_findings, null);
  feedToStrategist(client, report.id, []);
  client.discardWeek(addDays(START, 7), "again");
  startWeek(client, addDays(START, 7));
  await runWeek(llm, client, addDays(START, 7));
  const planning = calls.filter((c) => c.agent === "Marketing Strategist").at(-1)!.inputs;
  assert.equal(planning.growth_findings.executive_summary, "Keep Reels");
  assert.deepEqual(planning.growth_findings.accepted_recommendations, ["Make two Reels a week tutorials"]);
  assert.deepEqual(planning.growth_findings.approved_strategy_changes, []);
  assert.deepEqual(planning.growth_findings.not_approved_do_not_apply, ["Drop the Future pillar"]);
  assert.equal(planning.results.measured, 1);
  assert.equal(client.brandBrain().brain.content_pillars, PILLARS, "the Brand Brain is never changed by the report");
});

test("lint catches format and length problems", () => {
  assert.deepEqual(lint("POST", draftOf()), []);
  assert.equal(lint("REEL", draftOf({ caption: "x".repeat(2300) })).length, 3); // length, format and template
  const reel = (seconds: number[], voiceover = "ok") => draftOf({ format: "reel", script: seconds.map((s) => ({ seconds: s, visual: "v", voiceover, on_screen_text: "t" })) });
  assert.deepEqual(lint("REEL", reel([2, 23])), []);
  assert.match(lint("REEL", reel([2, 50])).join(), /20 to 40/);
  assert.match(lint("REEL", reel([10, 15])).join(), /first scene/);
  assert.match(lint("REEL", reel([2, 20], "word ".repeat(60))).join(), /too much/);
  assert.match(lint("POST", draftOf({ caption: "Happy holidays" })).join(), /Seasonal/);
  assert.deepEqual(lint("POST", draftOf({ caption: "Our AI proposed a holiday post" }), "KISHTARA Build-in-Public"), []);
});

test("the pillar mix follows the Brand Brain, not the model", async () => {
  const pillars = parsePillars(PILLARS);
  const slots = pillarSlots(START, pillars);
  assert.deepEqual(pillars.map((p) => slots.filter((s) => s.pillar === p.name).length), [4, 4, 3, 2, 1]);
  assert.ok(slots.every((s, i) => s.pillar !== slots[i - 1]?.pillar));
  assert.throws(() => parsePillars("A: 50%\nB: 40%"), /add up to 90%/);
  assert.throws(() => parsePillars("Some ideas"), /Name: 30%/);
  const { client, week } = setup();
  await week(fakeAgents().llm);
  assert.deepEqual(client.listContent().map((i) => i.plan.pillar), slots.map((s) => s.pillar));
});

test("off-brand topics are replaced before anything is written", async () => {
  const { client, week } = setup();
  const { llm, calls } = fakeAgents((agent, data, inputs) => {
    if (agent === "Marketing Strategist" && inputs.slots) data.ideas[0].topic = "Four holiday customer messages"; // the Brand Guardian misses it, the word check does not
    if (inputs.topics?.length === 14) Object.assign(data.checks[1], { belongs: false, problem: "Generic" });
    return data;
  });
  assert.equal((await week(llm)).status, "IDLE");
  const replace = calls[2]!;
  assert.deepEqual(replace.inputs.rejected.map((r: any) => r.problem), ['Seasonal content ("holiday").', "Generic"]);
  assert.ok(!client.listContent().some((i) => /holiday/.test(i.plan.topic)));

  const stubborn = setup();
  const bad = fakeAgents((_, data, inputs) => (inputs.topics && Object.assign(data.checks[0], { belongs: false, problem: "Generic" }), data));
  const project = await stubborn.week(bad.llm);
  assert.match(project.error!, /still off-brand/);
  assert.equal(stubborn.client.listContent().length, 0);
  assert.ok(!bad.calls.some((c) => c.agent === "Copywriter"));
});

test("a discarded week is kept aside and its reason reaches the next plan", async () => {
  const { store, client, week } = setup();
  await week(fakeAgents().llm);
  client.discardWeek(START, "Too generic");
  assert.equal(client.listContent().length, 0);
  assert.equal((store.db.prepare("SELECT items FROM discarded_weeks").get() as any).items.includes("Caption"), true);
  const { llm, calls } = fakeAgents();
  await week(llm);
  assert.equal(calls[0]!.inputs.discarded_weeks[0].reason, "Too generic");
  assert.equal(client.listContent().length, 14);
  actOnContent(client, client.listContent()[0]!.id, { action: "approve" });
  assert.throws(() => client.discardWeek(START, "x"), /cannot be discarded/);
});

test("Claude Code runs without API keys, files, shell or local settings", () => {
  const env = claudeCodeEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "k", ANTHROPIC_PROFILE: "p", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CONFIG_DIR: "/c" });
  assert.deepEqual(env, { PATH: "/bin", CLAUDE_CONFIG_DIR: "/c" });
  const tool = strictTool("submit_result", "Submit", SpecialistResult);
  const request = { system: "S", messages: [], container: null };
  const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
  const plain = claudeArgs({ ...request, tools: [tool] }, undefined);
  assert.equal(value(plain, "--tools"), "");
  assert.equal(value(plain, "--setting-sources"), "");
  assert.ok(plain.includes("--strict-mcp-config") && !plain.includes("--model"));
  assert.equal(JSON.parse(value(plain, "--json-schema")!).properties.tool_calls.items.anyOf[0].properties.name.const, "submit_result");
  assert.equal(value(claudeArgs({ ...request, tools: [{ type: "web_search_20260318", name: "web_search" }, tool] }), "--tools"), "WebSearch");
});

test("Claude Code answers become agent messages, and errors are not hidden", () => {
  const usage = { input_tokens: 1, output_tokens: 2 };
  const ok = parseOutput(JSON.stringify({ is_error: false, usage, structured_output: { text: "", tool_calls: [{ name: "t", input: { a: 1 } }] } }));
  assert.equal(ok.stop_reason, "tool_use");
  assert.equal(parseOutput(JSON.stringify({ usage, structured_output: { text: "Hi", tool_calls: [] } })).stop_reason, "end_turn");
  assert.throws(() => parseOutput(JSON.stringify({ is_error: true, result: "Usage limit reached" })), /Usage limit reached/);
  assert.throws(() => parseOutput(JSON.stringify({ is_error: false, result: "prose" })), /no usable answer/);
  assert.equal(transcript([{ role: "user", content: "Only" }]), "Only");
  assert.match(transcript([{ role: "user", content: "A" }, { role: "assistant", content: ok.content as any }]), /toolu_/);
});
