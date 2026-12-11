import { readFileSync } from "node:fs";
import { z } from "zod";
import { AGENTS, AgentIdSchema, getAgent } from "./agents.ts";
import { BRAND_BRAIN_FIELDS, BRAND_FIELD_KEYS, CampaignBrief, EXTERNAL_ACTIONS } from "./domain.ts";
import { explainError, inputTokens, replayable, strictTool, textOf, toolUses, type Llm, type MessageParam, type ToolUse } from "./llm.ts";
import { instagramState } from "./instagram.ts";
import { runSpecialist } from "./specialist.ts";
import type { ClientStore, Task } from "./store.ts";

/** Limits for one user message, so a confused run cannot keep spending. */
export const LIMITS = { turns: 20, tasks: 10 };

const prompt = (file: string) => readFileSync(new URL(`../prompts/${file}`, import.meta.url), "utf8");
const SYSTEM = `${prompt("cmo.md")}\n${prompt("runtime.md")}`;

interface Context {
  llm: Llm;
  store: ClientStore;
  projectId: string;
  tasksLeft: number;
}
/** A problem the CMO can fix itself. It is sent back as a tool error. */
class ToolError extends Error {}

function tool<S extends z.ZodObject>(description: string, schema: S, run: (input: z.infer<S>, ctx: Context) => unknown) {
  return { description, schema, run: (input: unknown, ctx: Context) => run(schema.parse(input) as z.infer<S>, ctx) };
}

const summary = (t: Task) => ({
  task_id: t.id,
  campaign_id: t.brief.campaign_id,
  agent: t.agent,
  objective: t.brief.objective,
  status: t.status,
  external_action: t.brief.external_action,
});

const TOOLS = {
  get_brand_brain: tool("Read everything known about this client, including which fields are still empty.", z.object({}), (_, { store }) => {
    const { name, brain } = store.brandBrain();
    return { business_name: name, brand_brain: brain, empty_fields: BRAND_FIELD_KEYS.filter((k) => !brain[k]?.trim()) };
  }),

  fill_brand_brain: tool(
    "Save a lasting business fact that the user stated. Works only on empty fields. The user changes existing ones in the dashboard.",
    z.object({ field: z.enum(BRAND_FIELD_KEYS), value: z.string() }),
    ({ field, value }, { store }) => {
      if (store.brandBrain().brain[field]?.trim()) throw new ToolError(`"${BRAND_BRAIN_FIELDS[field]}" already has a value. Ask the user to change it in the Brand Brain.`);
      store.updateBrain({ [field]: value }, "cmo");
      return { saved: field };
    },
  ),

  create_campaign: tool("Save a campaign brief and get its campaign ID.", CampaignBrief, (brief, { store, projectId }) => ({
    campaign_id: store.createCampaign(projectId, brief),
  })),

  delegate_task: tool(
    "Give a specialist one task and wait for the result.",
    z.object({
      agent: AgentIdSchema,
      campaign_id: z.string().nullable().describe("Null for work outside a campaign."),
      objective: z.string(),
      business_context: z.string().describe("Why this matters to the business, and the Brand Brain points that matter most here."),
      instructions: z.string(),
      required_inputs: z.string(),
      expected_output: z.string().describe("The deliverable and its format."),
      priority: z.enum(["high", "medium", "low"]),
      depends_on: z.array(z.string()).describe("IDs of earlier tasks whose output this one needs."),
      external_action: z.enum(EXTERNAL_ACTIONS).describe("The action this deliverable is meant for. Anything except none needs human approval."),
      quality_criteria: z.array(z.string()),
    }),
    async ({ agent, ...brief }, ctx) => {
      const { store, projectId } = ctx;
      const spec = getAgent(agent);
      if (brief.campaign_id && !store.listCampaigns().some((c) => c.id === brief.campaign_id)) throw new ToolError(`Unknown campaign_id ${brief.campaign_id}`);
      if (brief.external_action === "none" && spec.alwaysApprove) brief.external_action = spec.alwaysApprove;
      for (const id of brief.depends_on) {
        const status = store.task(id)?.status;
        if (!status) throw new ToolError(`Unknown task ${id} in depends_on`);
        // Rejected work can be revised but never sent onward. Reviewers may read unapproved drafts.
        const usable =
          status === "COMPLETED" ||
          (status === "AWAITING_APPROVAL" && spec.reviewer) ||
          (status === "NEEDS_REVISION" && agent === store.task(id)!.agent);
        if (!usable) throw new ToolError(`Task ${id} is ${status}, so the ${spec.name} cannot build on it yet.`);
      }
      if (ctx.tasksLeft <= 0) throw new ToolError(`The limit of ${LIMITS.tasks} tasks per user message is reached. Report progress and let the user decide how to continue.`);
      ctx.tasksLeft--;
      const id = store.createTask(projectId, agent, brief);
      const done = await runSpecialist(ctx.llm, store, store.task(id)!);
      return { ...summary(done), result: done.result };
    },
  ),

  list_tasks: tool("List this project's tasks with their status and any human approval decision.", z.object({}), ({}, { store, projectId }) => {
    const approvals = store.listApprovals();
    return store.listTasks(projectId).map((t) => {
      const approval = approvals.find((a) => a.task_id === t.id);
      return { ...summary(t), approval: approval ? { status: approval.status, note: approval.note } : null };
    });
  }),

  get_instagram_status: tool("Read the Instagram page's recorded results, the content pipeline and the latest weekly report.", z.object({}), (_, { store }) => {
    const { performance, items, reports } = instagramState(store);
    const pipeline = items.map(({ date, kind, status, plan }) => ({ date, kind, status, topic: plan.topic }));
    return { performance, pipeline, latest_report: reports[0]?.text ?? null };
  }),

  get_task: tool("Read one task's full brief and result.", z.object({ task_id: z.string() }), ({ task_id }, { store }) => {
    const task = store.task(task_id);
    if (!task) throw new ToolError(`Unknown task ${task_id}`);
    return { ...summary(task), brief: task.brief, result: task.result };
  }),
};
export const CMO_TOOL_NAMES = Object.keys(TOOLS);
const toolDefinitions = Object.entries(TOOLS).map(([name, t]) => strictTool(name, t.description, t.schema));

async function callTool(use: ToolUse, ctx: Context) {
  const reply = (value: unknown, is_error = false) => ({ type: "tool_result" as const, tool_use_id: use.id, is_error, content: JSON.stringify(value) });
  try {
    if (!Object.hasOwn(TOOLS, use.name)) throw new ToolError(`Unknown tool ${use.name}`);
    return reply(await TOOLS[use.name as keyof typeof TOOLS].run(use.input, ctx));
  } catch (error) {
    if (error instanceof ToolError || error instanceof z.ZodError) return reply({ error: error.message }, true);
    throw error;
  }
}

/** Handles one user message. The caller must have called store.startProject first. */
export async function runCmo(llm: Llm, store: ClientStore, projectId: string, userMessage: string): Promise<void> {
  try {
    store.addChat(projectId, "user", userMessage);
    const saved = store.history(projectId);
    const messages: MessageParam[] = saved.messages;
    let container = saved.container;
    messages.push({ role: "user", content: `[Date: ${new Date().toISOString().slice(0, 10)}]\n${userMessage}` });
    store.saveHistory(projectId, messages, container);

    const ctx: Context = { llm, store, projectId, tasksLeft: LIMITS.tasks };
    for (let turn = 0; turn < LIMITS.turns; turn++) {
      const response = await llm({ system: SYSTEM, messages, tools: toolDefinitions, container });
      container = response.container?.id ?? container;
      store.addUsage(projectId, inputTokens(response), response.usage.output_tokens);
      if (response.stop_reason === "refusal") throw new Error("The model declined this request for safety reasons. Try rephrasing it.");
      if (response.stop_reason === "max_tokens") throw new Error("The CMO's answer was cut off because it was too long. Ask for a smaller piece of work.");

      messages.push(replayable(response));
      const uses = toolUses(response);
      if (uses.length) messages.push({ role: "user", content: await Promise.all(uses.map((u) => callTool(u, ctx))) });
      // Saved only once every tool call has its result, so the history can always be continued.
      store.saveHistory(projectId, messages, container);

      if (!uses.length && response.stop_reason !== "pause_turn") {
        store.addChat(projectId, "cmo", textOf(response) || "(The CMO finished without a written report.)");
        store.finishProject(projectId, null);
        return;
      }
    }
    throw new Error(`Stopped after ${LIMITS.turns} steps. Finished tasks are saved. Send a message to continue.`);
  } catch (error) {
    store.finishProject(projectId, explainError(error));
  }
}
