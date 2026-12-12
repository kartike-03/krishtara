import { Composition } from "remotion";
import { Reel } from "./Reel.tsx";
import { reelFrames, type ReelProps } from "./types.ts";

const empty: ReelProps = {
  fps: 30, width: 1080, height: 1920, transitionFrames: 12, captionFont: "", showCaptions: false,
  palette: { burgundy: "#3A0E0F", ivory: "#FFF7F5", accent: "#641717", charcoal: "#1A1A1A" }, scenes: [],
};

export const Root = () => (
  <Composition
    id="KishtaraReel"
    component={Reel}
    defaultProps={empty}
    width={1080}
    height={1920}
    fps={30}
    durationInFrames={30}
    calculateMetadata={({ props }) => ({ durationInFrames: Math.max(1, reelFrames(props)), fps: props.fps, width: props.width, height: props.height })}
  />
);
