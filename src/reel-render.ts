import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReelProps } from "../remotion/types.ts";

/**
 * Renders the Remotion composition to a silent H.264 MP4. Audio is mixed afterwards with FFmpeg
 * (src/reel-audio.ts). Remotion and its bundler are loaded only when a video is made, so the app
 * starts as fast as before and tests that do not render never load them.
 */
const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "remotion", "index.ts");

let bundled: Promise<string> | null = null;
/** Bundles the composition once per run of the app. */
function bundleOnce(): Promise<string> {
  bundled ??= (async () => {
    const { bundle } = await import("@remotion/bundler");
    return bundle({ entryPoint: ENTRY, onProgress: () => {} });
  })().catch((e) => { bundled = null; throw e; });
  return bundled;
}

export interface RenderOptions {
  out: string;
  onFrame?: (renderedFrames: number) => void;
  /** Stops the render, for example when the app shuts down. */
  signal?: AbortSignal;
}

export async function renderSilentVideo(props: ReelProps, opts: RenderOptions): Promise<void> {
  if (!existsSync(ENTRY)) throw new Error("The Remotion composition is missing (remotion/index.ts).");
  const serveUrl = await bundleOnce();
  const { renderMedia, selectComposition, makeCancelSignal } = await import("@remotion/renderer");
  const inputProps = props as unknown as Record<string, unknown>;
  const composition = await selectComposition({ serveUrl, id: "KishtaraReel", inputProps, logLevel: "error" });
  const cancel = makeCancelSignal();
  opts.signal?.addEventListener("abort", () => cancel.cancel(), { once: true });
  await renderMedia({
    serveUrl,
    composition,
    inputProps,
    codec: "h264",
    crf: 18,
    pixelFormat: "yuv420p",
    x264Preset: "medium",
    muted: true,
    outputLocation: opts.out,
    overwrite: true,
    logLevel: "error",
    cancelSignal: cancel.cancelSignal,
    // Exact sRGB, so brand colours in the video match the HEX codes as closely as H.264 allows.
    colorSpace: "bt709",
    onProgress: ({ renderedFrames }) => opts.onFrame?.(renderedFrames),
  });
}
