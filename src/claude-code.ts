import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import type { Llm, LlmRequest, Message } from "./llm.ts";

const TIMEOUT_MS = 10 * 60_000;

/**
 * Runs the model through the Claude Code app installed on this computer, signed in by its owner.
 * KISHTARA never sees the sign-in. Variables that could switch Claude Code to a billed
 * API key or another provider are not passed on.
 */
export function claudeCodeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k === "CLAUDE_CONFIG_DIR" || !/^(ANTHROPIC|CLAUDE)/.test(k)));
}

export async function claudeCodeStatus(): Promise<{ ready: boolean; label: string }> {
  try {
    const { stdout } = await promisify(execFile)("claude", ["auth", "status", "--json"], { env: claudeCodeEnv(), timeout: 20_000 });
    const s = JSON.parse(stdout);
    if (s.loggedIn && s.authMethod === "claude.ai") return { ready: true, label: `Claude Code, ${s.subscriptionType ?? "claude.ai"} plan` };
    return { ready: false, label: "Claude Code is not signed in with a Claude subscription. Run `claude`, then /login." };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { ready: false, label: missing ? "Claude Code is not installed." : "Claude Code is not signed in. Run `claude`, then /login." };
  }
}

const PROTOCOL = `

# REPLY FORMAT

Give the next assistant turn as JSON. "text" is what you say. "tool_calls" lists the tools to call now, and several independent calls may go in one turn. Leave it empty only when you have finished. The results arrive in the next user turn.

Tools:
`;

type Tool = { name: string; description?: string; input_schema: object };
const customTools = (tools: LlmRequest["tools"]) => tools.filter((t) => "input_schema" in t) as unknown as Tool[];

export function claudeArgs({ system, tools }: LlmRequest, model = process.env.KISHTARA_MODEL): string[] {
  const custom = customTools(tools);
  const web = tools.some((t) => "type" in t && t.type?.startsWith("web_search"));
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["text", "tool_calls"],
    properties: {
      text: { type: "string" },
      tool_calls: {
        type: "array",
        items: {
          anyOf: custom.map((t) => ({
            type: "object",
            additionalProperties: false,
            required: ["name", "input"],
            properties: { name: { const: t.name }, input: t.input_schema },
          })),
        },
      },
    },
  };
  return [
    "-p",
    ...["--output-format", "json"],
    ...["--system-prompt", system + PROTOCOL + custom.map((t) => `- ${t.name}: ${t.description}`).join("\n")],
    ...["--json-schema", JSON.stringify(schema)],
    // No file or shell access, and none of this computer's hooks, plugins or connectors.
    ...["--tools", web ? "WebSearch" : ""],
    ...(web ? ["--allowedTools", "WebSearch"] : []),
    "--strict-mcp-config",
    ...["--setting-sources", ""],
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(model ? ["--model", model] : []),
  ];
}

export function transcript(messages: LlmRequest["messages"]): string {
  const [only] = messages;
  if (messages.length === 1 && typeof only?.content === "string") return only.content;
  const turns = messages.map(({ role, content }) => {
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []).filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
    return { role, content: parts };
  });
  return `The conversation so far, oldest first. Give the next assistant turn.\n\n${JSON.stringify(turns)}`;
}

/** Turns Claude Code's JSON output into the message shape the agents already use. */
export function parseOutput(stdout: string): Message {
  let out: any;
  try {
    out = JSON.parse(stdout);
  } catch {
    throw new Error("Claude Code returned an unreadable answer.");
  }
  if (out.is_error) throw new Error(`Claude Code stopped: ${out.result || out.subtype}`);
  const turn = out.structured_output;
  if (typeof turn?.text !== "string" || !Array.isArray(turn.tool_calls)) throw new Error("Claude Code returned no usable answer.");
  const uses = turn.tool_calls.map((c: any) => ({ type: "tool_use", id: `toolu_${randomUUID()}`, name: c.name, input: c.input }));
  return {
    content: [...(turn.text ? [{ type: "text", text: turn.text }] : []), ...uses],
    stop_reason: uses.length ? "tool_use" : "end_turn",
    usage: out.usage,
    container: null,
  } as unknown as Message;
}

export const claudeCodeLlm: Llm = async (request) => {
  const status = await claudeCodeStatus(); // checked every time, so a run can never move to API billing
  if (!status.ready) throw new Error(status.label);
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("claude", claudeArgs(request), { env: claudeCodeEnv(), cwd: tmpdir(), timeout: TIMEOUT_MS });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    child.on("error", reject);
    child.stdin.on("error", () => {}); // the exit handler reports why the program stopped early
    child.on("close", (code, signal) => {
      if (signal) reject(new Error("Claude Code took longer than 10 minutes and was stopped."));
      else if (out.trim()) resolve(out); // failures are described in the JSON too
      else reject(new Error(`Claude Code stopped (exit ${code}): ${err.trim().slice(0, 500)}`));
    });
    child.stdin.end(transcript(request.messages));
  });
  return parseOutput(stdout);
};
