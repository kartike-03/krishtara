import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

export type Message = Anthropic.Beta.Messages.BetaMessage;
export type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
export type ToolUse = Anthropic.Beta.Messages.BetaToolUseBlock;
export type ToolUnion = Anthropic.Beta.Messages.BetaToolUnion;

export interface LlmRequest {
  system: string;
  messages: MessageParam[];
  tools: ToolUnion[];
  container: string | null;
}
/** One model call. Tests replace this with a scripted fake. */
export type Llm = (request: LlmRequest) => Promise<Message>;

/** Uses the paid Claude API. Only chosen with KISHTARA_ENGINE=api. */
export function createApiLlm(): Llm {
  let client: Anthropic | undefined;
  return ({ system, messages, tools, container }) => {
    // Created on first use, so the dashboard still opens before credentials are set up.
    client ??= new Anthropic();
    return client.beta.messages
      .stream({
        model: "claude-opus-5-5",
        max_tokens: 64_000,
        output_config: { effort: "high" },
        cache_control: { type: "ephemeral" },
        // If a safety classifier declines a request, the API retries it on a suitable model.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system,
        messages,
        tools,
        ...(container ? { container } : {}),
      })
      .finalMessage();
  };
}

/** A strict tool: the API guarantees that inputs match the schema. */
export function strictTool(name: string, description: string, schema: z.ZodObject): ToolUnion {
  const { $schema: _, ...input_schema } = z.toJSONSchema(schema);
  return { name, description, strict: true, input_schema: input_schema as Anthropic.Beta.Messages.BetaTool.InputSchema };
}

export const toolUses = (message: Message) => message.content.filter((b): b is ToolUse => b.type === "tool_use");
export const textOf = (message: Message) =>
  message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();

/**
 * Assistant content to send back on the next request. When a fallback model took
 * over partway, the first model's thinking and unfinished tool calls must not be replayed.
 */
export function replayable(message: Message): MessageParam {
  const { content } = message;
  const boundary = content.findLastIndex((b) => b.type === "fallback");
  if (boundary < 0) return { role: "assistant", content };
  const answered = new Set(content.flatMap((b) => ("tool_use_id" in b ? [b.tool_use_id] : [])));
  const kept = content.filter((b, i) => {
    if (i >= boundary || b.type === "text" || b.type === "fallback" || "tool_use_id" in b) return true;
    return b.type === "server_tool_use" && answered.has(b.id);
  });
  return { role: "assistant", content: kept };
}

export const inputTokens = ({ usage }: Message) =>
  usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);

/** Turns an error into something a user can act on. */
export function explainError(error: unknown): string {
  if (error instanceof Anthropic.AuthenticationError) return "The Claude API rejected the credentials. Check your sign-in or API key.";
  if (error instanceof Anthropic.RateLimitError) return "The Claude API rate limit was reached. Wait a little and try again.";
  if (error instanceof Anthropic.APIConnectionError) return "Could not reach the Claude API. Check your internet connection.";
  if (error instanceof Anthropic.APIError) return `Claude API error ${error.status ?? ""}: ${error.message}`;
  // The SDK has no dedicated class for missing credentials.
  if (error instanceof Anthropic.AnthropicError && error.message.includes("authentication method"))
    return "Not connected to the Claude API yet. Run `ant auth login`, or put ANTHROPIC_API_KEY in the .env file, then restart KISHTARA.";
  return error instanceof Error ? error.message : String(error);
}
