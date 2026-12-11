import type { z } from "zod";
import { AGENTS, getAgent, specialistSystem } from "./agents.ts";
import { SpecialistResult } from "./domain.ts";
import { explainError, inputTokens, replayable, strictTool, toolUses, type Llm, type MessageParam, type ToolUnion } from "./llm.ts";
import type { ClientStore, Task } from "./store.ts";

const MAX_ATTEMPTS = 2;
const MAX_CALLS = 8; // includes resuming long web searches

const webSearch: ToolUnion = { type: "web_search_20260318", name: "web_search", max_uses: 6 };

const failed = (issue: string): SpecialistResult => ({
  status: "FAILED",
  output: "",
  evidence: [],
  issues: [issue],
  recommendations: [],
  next_action: "Decide whether to retry, reassign or report this to the user.",
});

/**
 * Runs one task to a final status. Problems become a FAILED task and are never thrown away.
 * With `dataSchema`, the result must also carry structured data of that shape.
 */
export async function runSpecialist(llm: Llm, store: ClientStore, task: Task, dataSchema?: z.ZodType): Promise<Task> {
  const { name } = AGENTS[task.agent];
  store.setTask(task.id, "IN_PROGRESS", name);
  let result: SpecialistResult;
  try {
    result = await produce(llm, store, task, dataSchema);
  } catch (error) {
    result = failed(explainError(error));
  }
  const needsApproval = result.status === "COMPLETED" && task.brief.external_action !== "none";
  store.setTask(task.id, needsApproval ? "AWAITING_APPROVAL" : result.status, name, result);
  if (needsApproval) store.requestApproval(task.id, task.brief.external_action);
  return store.task(task.id)!;
}

async function produce(llm: Llm, store: ClientStore, task: Task, dataSchema?: z.ZodType): Promise<SpecialistResult> {
  const messages: MessageParam[] = [{ role: "user", content: briefMessage(store, task) }];
  const schema = dataSchema ? SpecialistResult.extend({ data: dataSchema }) : SpecialistResult;
  const submitTool = strictTool("submit_result", "Return your finished work to the CMO. Call this exactly once.", schema);
  const tools = getAgent(task.agent).web ? [webSearch, submitTool] : [submitTool];
  let container: string | null = null;
  let attempts = 0;
  let problem = "";

  for (let call = 0; call < MAX_CALLS; call++) {
    const response = await llm({ system: specialistSystem(task.agent), messages, tools, container });
    container = response.container?.id ?? container;
    store.addUsage(task.project_id, inputTokens(response), response.usage.output_tokens);

    if (response.stop_reason === "refusal") return failed("The model declined this task for safety reasons.");
    if (response.stop_reason === "max_tokens") return failed("The deliverable was too long and was cut off. Split it into smaller tasks.");
    messages.push(replayable(response));
    if (response.stop_reason === "pause_turn") continue;

    const submissions = toolUses(response);
    const parsed = schema.safeParse(submissions[0]?.input);
    if (submissions.length === 1 && parsed.success && (parsed.data.status !== "COMPLETED" || parsed.data.output.trim())) return parsed.data;

    problem =
      submissions.length === 0 ? "No result was submitted. Call submit_result with the complete deliverable."
      : submissions.length > 1 ? "Call submit_result exactly once, with everything in one result."
      : !parsed.success ? "The result did not match the required format."
      : "Status was COMPLETED but the output was empty. Include the full deliverable.";
    if (++attempts >= MAX_ATTEMPTS) break;
    messages.push({
      role: "user",
      content: submissions.length
        ? submissions.map((s) => ({ type: "tool_result" as const, tool_use_id: s.id, is_error: true, content: problem }))
        : problem,
    });
  }
  return failed(`No valid deliverable was returned. ${problem}`.trim());
}

function briefMessage(store: ClientStore, task: Task) {
  const { depends_on, campaign_id, ...brief } = task.brief;
  const campaign = store.listCampaigns().find((c) => c.id === campaign_id);
  const earlier = depends_on.map((id) => {
    const t = store.task(id)!;
    const approval = store.listApprovals().find((a) => a.task_id === id);
    return { task_id: id, agent: AGENTS[t.agent].name, status: t.status, reviewer_note: approval?.note ?? null, result: t.result };
  });
  const data = {
    task: { task_id: task.id, campaign_id, agent: AGENTS[task.agent].name, depends_on, ...brief },
    campaign: campaign?.brief ?? null,
    brand_brain: store.brandBrain(),
    earlier_tasks: earlier,
  };
  return `Today is ${new Date().toISOString().slice(0, 10)}. Complete this task.\n\n${JSON.stringify(data, null, 2)}`;
}
