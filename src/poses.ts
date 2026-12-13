import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CHARACTER_ROOT } from "./characters.ts";

/**
 * The post pose library: fixed poses of the permanent characters, rendered once by
 * scripts/make-poses.ts as transparent cut-outs and placed on carousel slides by the template engine.
 * The Visual Planner picks a pose per slide by id; it can never invent a character or change one.
 */
export interface PoseDef {
  id: string;
  who: "claude" | "human" | "duo";
  label: string;
  /** What the pose says, for the Visual Planner. */
  mood: string;
  frame: number;
  crop?: "full" | "half" | "head";
  yaw?: number;
  claude?: { animation: string; expression: string };
  human?: { animation: string; expression: string };
}

export const POSES: PoseDef[] = [
  { id: "claude-happy", who: "claude", label: "Claude, happy", mood: "friendly, pleased, welcoming", frame: 10, claude: { animation: "Idle", expression: "Happy" } },
  { id: "claude-excited", who: "claude", label: "Claude, excited bounce", mood: "excited, celebrating, a win", frame: 14, claude: { animation: "ExcitedBounce", expression: "Excited" } },
  { id: "claude-thinking", who: "claude", label: "Claude, thinking", mood: "thinking, planning, working it out", frame: 30, claude: { animation: "Thinking", expression: "Thinking" } },
  { id: "claude-confused", who: "claude", label: "Claude, head tilt", mood: "confused, sceptical, 'really?'", frame: 20, claude: { animation: "Tilt", expression: "Confused" } },
  { id: "claude-surprised", who: "claude", label: "Claude, surprised", mood: "surprised, shocked, plot twist", frame: 12, claude: { animation: "Reaction", expression: "Surprised" } },
  { id: "claude-serious", who: "claude", label: "Claude, serious", mood: "serious, deadpan, the important rule", frame: 10, claude: { animation: "Idle", expression: "Serious" } },
  { id: "human-pointing", who: "human", label: "Human, pointing", mood: "look at this, pointing at the idea beside him", frame: 30, human: { animation: "Pointing", expression: "Happy" } },
  { id: "human-explaining", who: "human", label: "Human, explaining", mood: "explaining, presenting, here's how", frame: 24, crop: "half", human: { animation: "Explaining", expression: "Talking" } },
  { id: "human-confused", who: "human", label: "Human, confused", mood: "confused, lost, the relatable problem", frame: 20, crop: "half", human: { animation: "HandGestures", expression: "Confused" } },
  { id: "human-frustrated", who: "human", label: "Human, frustrated", mood: "frustrated, the pain point, it is not working", frame: 20, crop: "half", human: { animation: "FaceReaction", expression: "Frustrated" } },
  { id: "human-laughing", who: "human", label: "Human, laughing", mood: "laughing, the joke landed, relief", frame: 20, crop: "half", human: { animation: "FaceReaction", expression: "Laughing" } },
  { id: "human-surprised", who: "human", label: "Human, surprised", mood: "surprised, mind blown, wait what", frame: 12, crop: "half", human: { animation: "FaceReaction", expression: "Surprised" } },
  { id: "human-thinking", who: "human", label: "Human, thinking", mood: "thinking, deciding, the question", frame: 10, crop: "half", human: { animation: "Idle", expression: "Thinking" } },
  { id: "human-happy", who: "human", label: "Human, happy and nodding", mood: "agreeing, satisfied, it worked", frame: 10, human: { animation: "Nodding", expression: "Happy" } },
  { id: "human-head", who: "human", label: "Human, head (chat avatar)", mood: "avatar for chat bubbles", frame: 10, crop: "head", human: { animation: "Idle", expression: "Curious" } },
  { id: "duo-talking", who: "duo", label: "Claude and the Human talking", mood: "conversation, teamwork, the two of them together", frame: 20, claude: { animation: "Talking", expression: "Happy" }, human: { animation: "Listening", expression: "Curious" } },
  { id: "duo-laughing", who: "duo", label: "Claude and the Human laughing", mood: "fun ending, both celebrating", frame: 14, claude: { animation: "ExcitedBounce", expression: "Happy" }, human: { animation: "FaceReaction", expression: "Laughing" } },
];

export const POSE_IDS = POSES.map((p) => p.id) as [string, ...string[]];

export interface PoseFile { id: string; who: PoseDef["who"]; label: string; mood: string; crop: string; file: string; width: number; height: number }

let cache: { dir: string; poses: Map<string, PoseFile> } | undefined;
/** The rendered poses on disk (empty if the library has not been built). */
export function renderedPoses(dir = join(CHARACTER_ROOT, "poses")): Map<string, PoseFile> {
  if (cache?.dir === dir) return cache.poses;
  const file = join(dir, "poses.json");
  const list: PoseFile[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).poses : [];
  const poses = new Map(list.filter((p) => existsSync(join(dir, p.file))).map((p) => [p.id, p]));
  cache = { dir, poses };
  return poses;
}

const dataUris = new Map<string, string>();
/** A pose as an embedded image, so a slide renders with no file access. */
export function poseDataUri(id: string, dir = join(CHARACTER_ROOT, "poses")): { uri: string; pose: PoseFile } | null {
  const pose = renderedPoses(dir).get(id);
  if (!pose) return null;
  const key = join(dir, pose.file);
  if (!dataUris.has(key)) dataUris.set(key, `data:image/png;base64,${readFileSync(key).toString("base64")}`);
  return { uri: dataUris.get(key)!, pose };
}
