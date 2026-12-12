/**
 * The data a Reel video is rendered from. Written by src/reel-video.ts, read by the Remotion
 * composition. Everything is plain JSON: images and fonts arrive as data URLs, so the render
 * needs no server, network or files outside the props.
 */
export interface Rect { x: number; y: number; w: number; h: number }
export type LayerKind = "line" | "block" | "item" | "icon";
export interface ReelLayer {
  kind: LayerKind;
  /** Where the layer sits in the finished frame. It is drawn from that frame, pixel for pixel. */
  rect: Rect;
  /** Reveal order inside the scene, from 0. Headline lines share their block's step. */
  step: number;
}
export interface CaptionWord { text: string; from: number }
export interface Caption {
  /** Frames from the start of the scene. */
  from: number;
  to: number;
  words: CaptionWord[];
}
export type Transition = "fade" | "slide" | "wipe";
export interface ReelScene {
  /** The Visual Studio frame for this scene (PNG data URL). */
  frame: string;
  /** The same frame with its text and icons hidden: background, border and logo only. */
  plate: string;
  /** The logo bar. It stays still and is never scaled. */
  bar: Rect | null;
  layers: ReelLayer[];
  durationInFrames: number;
  /** Moves the animated content up, in px, to leave room for captions. */
  shift: number;
  background: "burgundy" | "ivory" | "charcoal";
  captions: Caption[];
  /** Top edge of this scene's caption band. Inside Instagram's safe area unless the scene is full. */
  captionTop: number;
  /** How this scene hands over to the next one. */
  transition: Transition;
}
export type ReelProps = {
  fps: number;
  width: number;
  height: number;
  transitionFrames: number;
  palette: { burgundy: string; ivory: string; accent: string; charcoal: string };
  /** Inter SemiBold for captions, as a woff2 data URL. */
  captionFont: string;
  showCaptions: boolean;
  scenes: ReelScene[];
};

/** Total length: scenes overlap during each transition. */
export const reelFrames = (p: Pick<ReelProps, "scenes" | "transitionFrames">) =>
  p.scenes.reduce((sum, s) => sum + s.durationInFrames, 0) - p.transitionFrames * Math.max(0, p.scenes.length - 1);
/** Where each scene starts on the final timeline, in frames. */
export const sceneStarts = (p: Pick<ReelProps, "scenes" | "transitionFrames">) => {
  const starts: number[] = [];
  let at = 0;
  for (const s of p.scenes) { starts.push(at); at += s.durationInFrames - p.transitionFrames; }
  return starts;
};
