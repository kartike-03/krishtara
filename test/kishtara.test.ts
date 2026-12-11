import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { AGENT_IDS } from "../src/agents.ts";
import { CMO_TOOL_NAMES, LIMITS, runCmo } from "../src/cmo.ts";
import { replayable, type Llm, type LlmRequest, type Message } from "../src/llm.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";

let n = 0;
const reply = (stop_reason: string, content: any[]) => ({ stop_reason, content, usage: { input_tokens: 10, output_tokens: 5 }, container: null }) as unknown as Message;
const say = (text: string) => reply("end_turn", [{ type: "text", text }]);
const call = (...calls: [string, object][]) => reply("tool_use", calls.map(([name, input]) => ({ type: "tool_use", id: `tu_${++n}`, name, input })));
const result = (over = {}) => ({ status: "COMPLETED", output: "The deliverable", evidence: [], issues: [], recommendations: [], next_action: "None", ...over });
const submit = (over = {}) => call(["submit_result", result(over)]);
const brief = (over = {}) => ({
  agent: "copywriter", campaign_id: null, objective: "Write a caption", business_context: "", instructions: "", required_inputs: "",
  expected_output: "", priority: "high", depends_on: [], external_action: "none", quality_criteria: [], ...over,
});
const isCmo = (r: LlmRequest) => r.system.includes("You are KISHTARA CMO");
const lastResults = (r: LlmRequest) => (r.messages.at(-1)!.content as any[]).map((b) => ({ error: b.is_error, value: JSON.parse(b.content) }));

/** Runs CMO steps in order. Specialists use the second function. */
function script(steps: ((r: LlmRequest) => Message)[], specialist: (r: LlmRequest) => Message = () => submit()): Llm {
  const queue = [...steps];
  return async (r) => (isCmo(r) ? queue.shift()!(r) : specialist(r));
}
function setup() {
  const store = new Store(":memory:");
  const client = store.createClient("Acme Tea", { brand_voice: "Warm" });
  const project = client.createProject("Launch");
  const run = async (llm: Llm, message = "Go") => {
    client.startProject(project);
    await runCmo(llm, client, project, message);
    return client.listProjects().find((p) => p.id === project)!;
  };
  return { store, client, project, run };
}

test("delegates work, passes earlier output on, and reports back", async () => {
  const { client, run } = setup();
  const seen: string[] = [];
  const project = await run(
    script(
      [
        () => call(["get_brand_brain", {}]),
        (r) => {
          assert.equal(lastResults(r)[0]!.value.brand_brain.brand_voice, "Warm");
          return call(["delegate_task", brief({ agent: "market_research" })]);
        },
        (r) => call(["delegate_task", brief({ depends_on: [lastResults(r)[0]!.value.task_id] })]),
        () => say("Done."),
      ],
      (r) => {
        seen.push(r.messages[0]!.content as string);
        return submit({ output: "Finding 42" });
      },
    ),
  );
  assert.equal(project.status, "IDLE");
  assert.deepEqual(client.listTasks().map((t) => t.status), ["COMPLETED", "COMPLETED"]);
  assert.ok(!seen[0]!.includes("Finding 42") && seen[1]!.includes("Finding 42"));
  assert.ok(project.input_tokens > 0);
  assert.equal((client.chat().at(-1) as any).text, "Done.");
});

test("external work waits for a person, and only the person can release it", async () => {
  const { client, run } = setup();
  let blocked: any;
  await run(
    script([
      // The CMO says "none", but the publishing agent always needs approval.
      () => call(["delegate_task", brief({ agent: "publishing" })]),
      (r) => call(["delegate_task", brief({ depends_on: [lastResults(r)[0]!.value.task_id] })]),
      (r) => ((blocked = lastResults(r)[0]), say("Waiting.")),
    ]),
  );
  assert.equal(blocked.error, true);
  assert.equal(client.listTasks().length, 1);
  assert.equal(client.listTasks()[0]!.status, "AWAITING_APPROVAL");
  assert.ok(!CMO_TOOL_NAMES.some((t) => /approv|publish|send|launch/.test(t)));

  const [approval] = client.listApprovals();
  assert.equal(approval!.action, "publish_content");
  client.decideApproval(approval!.id, "APPROVED", "");
  assert.equal(client.listTasks()[0]!.status, "COMPLETED");
  assert.throws(() => client.decideApproval(approval!.id, "REJECTED", ""), /already decided/);
});

test("rejected work goes back with the reviewer's note and cannot be used by others", async () => {
  const { client, run } = setup();
  await run(script([() => call(["delegate_task", brief({ external_action: "publish_content" })]), () => say("Waiting.")]));
  const id = client.listTasks()[0]!.id;
  client.decideApproval(client.listApprovals()[0]!.id, "REJECTED", "Too formal");
  let revisionBrief = "";
  let other: any;
  await run(
    script(
      [
        () => call(["delegate_task", brief({ agent: "social_media_manager", depends_on: [id] })], ["delegate_task", brief({ depends_on: [id] })]),
        (r) => ((other = lastResults(r)[0]), say("Revised.")),
      ],
      (r) => ((revisionBrief = r.messages[0]!.content as string), submit()),
    ),
  );
  assert.equal(other.error, true);
  assert.match(revisionBrief, /Too formal/);
});

test("a task is never completed without a deliverable", async () => {
  const { client, run } = setup();
  const answers = [submit({ output: "  " }), say("I finished it!")];
  await run(script([() => call(["delegate_task", brief()]), () => say("Failed.")], () => answers.shift()!));
  const [task] = client.listTasks();
  assert.equal(task!.status, "FAILED");
  assert.match(task!.result!.issues[0]!, /No valid deliverable/);
});

test("a specialist crash is recorded and the CMO carries on", async () => {
  const { client, run } = setup();
  const project = await run(
    script([() => call(["delegate_task", brief()]), () => say("It failed.")], () => {
      throw new Error("connection lost");
    }),
  );
  assert.equal(project.status, "IDLE");
  assert.deepEqual(client.listTasks()[0]!.result!.issues, ["connection lost"]);
});

test("the CMO can fill empty Brand Brain fields but not change existing ones", async () => {
  const { client, run } = setup();
  let results: any[] = [];
  await run(
    script([
      () => call(["fill_brand_brain", { field: "budget", value: "500 EUR" }], ["fill_brand_brain", { field: "brand_voice", value: "Cold" }]),
      (r) => ((results = lastResults(r)), say("Saved.")),
    ]),
  );
  assert.deepEqual(results.map((r) => r.error), [false, true]);
  assert.deepEqual(client.brandBrain().brain, { brand_voice: "Warm", budget: "500 EUR" });
});

test("spending limits stop a runaway run, which can then continue", async () => {
  const { client, run } = setup();
  let failure = "";
  const stuck = await run(async (r) => {
    if (!isCmo(r)) return submit();
    const last = r.messages.at(-1)!.content;
    if (Array.isArray(last)) failure = (last[0] as any).content;
    return call(["delegate_task", brief()]);
  });
  assert.equal(stuck.status, "FAILED");
  assert.equal(client.listTasks().length, LIMITS.tasks);
  assert.match(failure, /limit of/);
  assert.equal((await run(script([() => say("Back.")]))).status, "IDLE");
});

test("one client's data is unreachable from another", async () => {
  const { store, client, project, run } = setup();
  await run(script([() => call(["delegate_task", brief({ external_action: "publish_content" })]), () => say("ok")]));
  const other = store.createClient("Rival");
  assert.equal(other.task(client.listTasks()[0]!.id), null);
  assert.deepEqual([other.listTasks(), other.listApprovals(), other.chat(), other.listCampaigns()], [[], [], [], []]);
  assert.throws(() => other.startProject(project), /not found/);
  assert.throws(() => other.history(project), /not found/);
  assert.throws(() => other.decideApproval(client.listApprovals()[0]!.id, "APPROVED", ""), /not found/);
  assert.ok(!JSON.stringify(other.auditLog()).includes("caption"));
});

test("the audit log cannot be edited, and interrupted work is reported", () => {
  const { store, client, project } = setup();
  assert.throws(() => store.db.exec("DELETE FROM audit"), /append-only/);
  assert.throws(() => store.db.exec("UPDATE audit SET actor='x'"), /append-only/);
  client.startProject(project);
  client.createTask(project, "copywriter", brief() as any);
  store.recoverInterrupted();
  assert.equal(client.listTasks()[0]!.status, "FAILED");
  assert.equal(client.listProjects()[0]!.status, "FAILED");
});

test("unfinished blocks before a fallback are not replayed", () => {
  const message = reply("end_turn", [
    { type: "thinking", thinking: "", signature: "a" },
    { type: "text", text: "Hi" },
    { type: "tool_use", id: "x", name: "t", input: {} },
    { type: "fallback" },
    { type: "thinking", thinking: "", signature: "b" },
    { type: "text", text: "there" },
  ]);
  assert.deepEqual((replayable(message).content as any[]).map((b) => b.type), ["text", "fallback", "thinking", "text"]);
});

test("all 17 specialists exist", () => assert.equal(AGENT_IDS.length, 17));

test("the web API runs a project and rejects foreign requests", async (t) => {
  const store = new Store(":memory:");
  const app = createApp(store, async () => say("Hello from the CMO")).listen(0, "127.0.0.1");
  t.after(() => app.close());
  await new Promise((r) => app.once("listening", r));
  const { port } = app.address() as AddressInfo;
  const http = (method: string, path: string, body?: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = request({ port, host: "127.0.0.1", method, path, headers }, async (res) => {
        let text = "";
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode!, json: JSON.parse(text) });
      });
      req.on("error", reject).end(body === undefined ? undefined : JSON.stringify(body));
    });

  const { id } = (await http("POST", "/api/clients", { name: "Acme" })).json;
  assert.equal((await http("PUT", `/api/clients/${id}/brain`, { budget: "100" })).status, 200);
  assert.equal((await http("PUT", `/api/clients/${id}/brain`, { hacked: "1" })).status, 400);
  const project = (await http("POST", `/api/clients/${id}/projects`, { message: "Plan a launch" })).json;
  assert.ok(project.id);
  await new Promise((r) => setTimeout(r, 20));
  const state = (await http("GET", `/api/clients/${id}`)).json;
  assert.equal(state.chat.at(-1).text, "Hello from the CMO");
  assert.equal(state.brain.budget, "100");

  assert.equal((await http("GET", "/api/clients/nope")).status, 404);
  assert.equal((await http("POST", "/api/clients", { name: "x" }, { "content-type": "text/plain" })).status, 415);
  assert.equal((await http("GET", "/api/clients", undefined, { host: "evil.example" })).status, 403);
});
