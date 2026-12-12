import { z } from "zod";
import { TEMPLATE_IDS } from "./visual.ts";

export const TASK_STATUSES = [
  "PENDING",
  "IN_PROGRESS",
  "COMPLETED",
  "NEEDS_REVISION",
  "BLOCKED",
  "FAILED",
  "AWAITING_APPROVAL",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Section 4 of the CMO prompt. Keys are stored; labels are shown in the dashboard. */
export const BRAND_BRAIN_FIELDS = {
  industry: "Industry",
  business_model: "Business model",
  products_services: "Products and services",
  target_audience: "Target audience",
  customer_personas: "Customer personas",
  pain_points: "Customer pain points",
  positioning: "Brand positioning",
  content_pillars: "Content pillars (one per line, like Name: 30%)",
  content_restrictions: "Content restrictions",
  development_progress: "Development progress (true facts for build-in-public content)",
  brand_voice: "Brand voice",
  brand_guidelines: "Brand guidelines and visual identity",
  objectives: "Marketing objectives",
  current_channels: "Current marketing channels",
  competitors: "Competitors",
  budget: "Available marketing budget",
  existing_campaigns: "Existing campaigns",
  historical_performance: "Historical performance data",
  constraints: "Business constraints",
  approval_preferences: "Approval preferences",
} as const;
export type BrandField = keyof typeof BRAND_BRAIN_FIELDS;
export const BRAND_FIELD_KEYS = Object.keys(BRAND_BRAIN_FIELDS) as [BrandField, ...BrandField[]];
export type BrandBrain = Partial<Record<BrandField, string>>;
export const BrandBrainInput = z.partialRecord(z.enum(BRAND_FIELD_KEYS), z.string().max(20_000));

/** Section 9 of the CMO prompt: anything other than "none" needs a person to approve it. */
export const EXTERNAL_ACTIONS = [
  "none",
  "publish_content",
  "launch_ads",
  "increase_ad_budget",
  "send_bulk_email",
  "change_positioning",
  "sensitive_claim",
  "sensitive_customer_reply",
  "delete_data",
] as const;
export type ExternalAction = (typeof EXTERNAL_ACTIONS)[number];

// The schemas below are sent to the API as strict tool schemas, so they stay
// simple: every field required, no length limits. Extra checks live in code.
export const CampaignBrief = z.object({
  name: z.string(),
  business_objective: z.string(),
  target_audience: z.string(),
  customer_problem: z.string(),
  core_message: z.string(),
  offer: z.string(),
  channels: z.array(z.string()),
  timeline: z.string(),
  content_assets: z.array(z.string()),
  required_agents: z.array(z.string()),
  budget: z.string(),
  kpis: z.array(z.string()),
  dependencies: z.array(z.string()),
  approval_requirements: z.array(z.string()),
});
export type CampaignBrief = z.infer<typeof CampaignBrief>;

export const SpecialistResult = z.object({
  status: z.enum(["COMPLETED", "BLOCKED", "FAILED"]),
  output: z.string().describe("The full deliverable, in Markdown."),
  evidence: z.array(z.string()).describe("Sources or Brand Brain facts that support the output. Empty if none."),
  issues: z.array(z.string()).describe("Problems, limitations and assumptions. Empty if none."),
  recommendations: z.array(z.string()),
  next_action: z.string(),
});
/** `data` holds the structured part of a deliverable, for tasks that ask for one. */
export type SpecialistResult = z.infer<typeof SpecialistResult> & { data?: unknown };

// Instagram content. These are also sent to the model as schemas.
export const PlanItem = z.object({
  topic: z.string(),
  pillar: z.string(),
  goal: z.enum(["reach", "saves", "shares", "follows", "comments"]),
  angle: z.string().describe("What makes this worth watching or saving for the target audience."),
  takeaway: z.string().describe("The one thing the viewer can do or understand afterwards."),
  relevance: z.string().describe("Why this belongs on an AI Marketing OS page and not on a general business page."),
});
export type PlanItem = z.infer<typeof PlanItem>;

export const Draft = z.object({
  format: z.enum(["single_image", "carousel", "reel"]),
  template: z.enum(TEMPLATE_IDS).describe("The brand template this uses."),
  keywords: z.array(z.string()).describe("1 to 6 short words or phrases to emphasise, copied exactly from the on-screen text."),
  hook: z.string().describe("The first line or the first two seconds."),
  script: z.array(z.object({
    seconds: z.number().describe("Length of the scene. 0 for feed posts."),
    visual: z.string().describe("Exactly what is shown."),
    voiceover: z.string().describe("The spoken words. Empty for feed posts."),
    on_screen_text: z.string().describe("The text on the slide or on screen."),
    speaker: z.enum(["claude", "human", "none"]).optional().describe("Reels: who speaks the voiceover line in this scene. none for a silent beat or a feed post."),
    characters: z.string().optional().describe('Character Studio direction: the shot (both, claude or human), then each visible character\'s animation and expression, using only the listed names, e.g. "both; Claude: Talking, Serious; Human: Listening, Confused". Feed posts: the character moment on the slide, if any.'),
  })).describe("One entry per Reel scene or carousel slide. A single image has one entry."),
  takeaway: z.string().describe("The actionable takeaway, in one sentence."),
  caption: z.string().describe("The complete caption, without the hashtags."),
  cta: z.string().describe("The call to action, which must also appear in the caption or the script."),
  hashtags: z.array(z.string()),
  creative_brief: z.string().describe("What is specific to this piece, made with KISHTARA's free tools (Character Studio clips of the two characters, Visual Studio graphics, screen recordings, editing): scenes, overlays, diagrams. Size, colours, fonts, margins and logo placement are added from the template."),
  alt_text: z.string(),
});
export type Draft = z.infer<typeof Draft>;

const count = z.number().int().min(0).max(1_000_000_000);
export const Metrics = z.object({ reach: count, views: count, likes: count, comments: count, saves: count, shares: count, follows: count });
export type Metrics = z.infer<typeof Metrics>;
