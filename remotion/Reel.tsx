import { useEffect, useState, type CSSProperties } from "react";
import { AbsoluteFill, cancelRender, continueRender, delayRender, Easing, Img, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { TransitionSeries, linearTiming, type TransitionPresentation } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { slide } from "@remotion/transitions/slide";
import { wipe } from "@remotion/transitions/wipe";
import type { Caption, ReelLayer, ReelProps, ReelScene, Rect, Transition } from "./types.ts";

/**
 * KISHTARA Reel. Every pixel of text, icon and logo comes from the Visual Studio frame, which
 * passed brand QA; this file only moves those pixels. Layers are cut from the frame and revealed
 * in order, the background plate drifts slowly, and the logo bar never moves or scales.
 */
const STAGGER = 7;
const LEAD = 4;

const presentation = (t: Transition) =>
  (t === "slide" ? slide({ direction: "from-bottom" }) : t === "wipe" ? wipe({ direction: "from-left" }) : fade()) as TransitionPresentation<Record<string, unknown>>;

/** A rectangle of the frame, drawn at its own place. */
const Cut = ({ frame, rect, style, inner }: { frame: string; rect: Rect; style?: CSSProperties; inner?: CSSProperties }) => (
  <div style={{ position: "absolute", left: rect.x, top: rect.y, width: rect.w, height: rect.h, overflow: "hidden", ...style }}>
    <Img src={frame} style={{ position: "absolute", left: -rect.x, top: -rect.y, width: 1080, height: 1920, maxWidth: "none", ...inner }} />
  </div>
);

function Layer({ frame, layer, sceneFrame, fps }: { frame: string; layer: ReelLayer; sceneFrame: number; fps: number }) {
  const start = LEAD + layer.step * STAGGER;
  const p = spring({ frame: sceneFrame - start, fps, config: { damping: 200, mass: 0.7 }, durationInFrames: 20 });
  if (layer.kind === "line") {
    // Editorial line reveal: each headline line rises out of its own mask.
    // The line is cut out first (inner box), then that box slides up inside its mask, so only the
    // line's own pixels ever move: nothing from the line above shows through.
    const r = layer.rect;
    return (
      <div style={{ position: "absolute", left: r.x, top: r.y, width: r.w, height: r.h, overflow: "hidden" }}>
        <div style={{ position: "absolute", inset: 0, overflow: "hidden", transform: `translateY(${(1 - p) * r.h * 0.9}px)`, opacity: Math.min(1, p * 1.6) }}>
          <Img src={frame} style={{ position: "absolute", left: -r.x, top: -r.y, width: 1080, height: 1920, maxWidth: "none" }} />
        </div>
      </div>
    );
  }
  if (layer.kind === "icon") {
    return <Cut frame={frame} rect={layer.rect} style={{ opacity: p, transform: `scale(${0.82 + 0.18 * p})`, transformOrigin: "center" }} />;
  }
  const rise = layer.kind === "item" ? 34 : 24;
  return <Cut frame={frame} rect={layer.rect} style={{ opacity: p, transform: `translateY(${(1 - p) * rise}px)` }} />;
}

function Captions({ captions, sceneFrame, top, ink, panel, font }: { captions: Caption[]; sceneFrame: number; top: number; ink: string; panel: string; font: string }) {
  const c = captions.find((x) => sceneFrame >= x.from && sceneFrame < x.to);
  if (!c) return null;
  const opacity = interpolate(sceneFrame, [c.from, c.from + 4, c.to - 4, c.to], [0, 1, 1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return (
    <div style={{ position: "absolute", left: 96, right: 96, top, display: "flex", justifyContent: "center", opacity }}>
      <div style={{ background: panel, color: ink, fontFamily: font, fontWeight: 600, fontSize: 44, lineHeight: 1.25, padding: "18px 30px", textAlign: "center", maxWidth: 888, letterSpacing: "-0.005em" }}>
        {c.words.map((w, i) => (
          // Words light up as the narration reaches them.
          <span key={i} style={{ opacity: sceneFrame >= w.from ? 1 : 0.42 }}>{(i ? " " : "") + w.text}</span>
        ))}
      </div>
    </div>
  );
}

function Scene({ scene, props }: { scene: ReelScene; props: ReelProps }) {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const d = scene.durationInFrames;
  const t = interpolate(f, [0, d], [0, 1], { extrapolateRight: "clamp", easing: Easing.inOut(Easing.ease) });
  // Parallax: the plate drifts and zooms more than the content above it.
  const plate: CSSProperties = { transform: `scale(${1 + 0.05 * t}) translateY(${-14 * t}px)`, transformOrigin: "50% 45%" };
  const content: CSSProperties = { transform: `translateY(${-scene.shift - 8 * t}px) scale(${1 + 0.012 * t})`, transformOrigin: "50% 50%" };
  const dark = scene.background !== "ivory";
  return (
    <AbsoluteFill style={{ backgroundColor: dark ? props.palette.burgundy : props.palette.ivory, overflow: "hidden" }}>
      <AbsoluteFill style={plate}><Img src={scene.plate} style={{ width: 1080, height: 1920 }} /></AbsoluteFill>
      <AbsoluteFill style={content}>
        {scene.layers.map((l, i) => <Layer key={i} frame={scene.frame} layer={l} sceneFrame={f} fps={fps} />)}
      </AbsoluteFill>
      {scene.bar && <Cut frame={scene.frame} rect={scene.bar} />}
      {props.showCaptions && (
        <Captions captions={scene.captions} sceneFrame={f} top={scene.captionTop} font="KishtaraCaption, Inter, sans-serif"
          panel={dark ? props.palette.ivory : props.palette.burgundy} ink={dark ? props.palette.burgundy : props.palette.ivory} />
      )}
    </AbsoluteFill>
  );
}

/** Holds every frame until the caption font has loaded, so no frame falls back to another font. */
function useCaptionFont(src: string) {
  const [handle] = useState(() => (src ? delayRender("Loading the caption font") : null));
  useEffect(() => {
    if (handle === null) return;
    const face = new FontFace("KishtaraCaption", `url(${src}) format("woff2")`, { weight: "600" });
    face.load().then((f) => { document.fonts.add(f); continueRender(handle); }).catch((e) => cancelRender(e));
  }, [handle, src]);
}

export const Reel = (props: ReelProps) => {
  useCaptionFont(props.captionFont);
  return (
  <AbsoluteFill style={{ backgroundColor: props.palette.burgundy }}>
    <TransitionSeries>
      {props.scenes.flatMap((scene, i) => {
        const parts = [
          <TransitionSeries.Sequence key={`s${i}`} durationInFrames={scene.durationInFrames}>
            <Scene scene={scene} props={props} />
          </TransitionSeries.Sequence>,
        ];
        if (i < props.scenes.length - 1) {
          parts.push(<TransitionSeries.Transition key={`t${i}`} presentation={presentation(scene.transition)} timing={linearTiming({ durationInFrames: props.transitionFrames })} />);
        }
        return parts;
      })}
    </TransitionSeries>
  </AbsoluteFill>
  );
};
