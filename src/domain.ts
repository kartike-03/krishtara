import { z } from "zod";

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
  brand_voice: "Brand voice",
  brand_guidelines: "Brand guidelines",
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
export type SpecialistResult = z.infer<typeof SpecialistResult>;
