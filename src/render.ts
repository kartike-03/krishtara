import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Renders HTML to PNG with the Chrome or Chromium already installed on this computer, driven over
 * the DevTools protocol with Node's own WebSocket. No extra packages, services or costs.
 */
const CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
];

export function findChrome(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.KISHTARA_CHROME) return existsSync(env.KISHTARA_CHROME) ? env.KISHTARA_CHROME : null;
  return CANDIDATES.find((p) => existsSync(p)) ?? null;
}
export const NO_CHROME = "Google Chrome or Chromium was not found, so slides cannot be rendered. Install Chrome, or set KISHTARA_CHROME to its path, then restart KISHTARA.";

export interface Rendered<M> {
  png: Buffer;
  preview: Buffer;
  /** What the inspect expression returned, after fonts and images loaded. */
  measure: M;
}
export interface Renderer {
  /** transparent: a page with no background becomes a PNG with alpha (used for Reel caption overlays). */
  render<M>(html: string, size: { width: number; height: number }, inspect: string, opts?: { transparent?: boolean }): Promise<Rendered<M>>;
  close(): void;
}

const CALL_TIMEOUT = 30_000;

export async function openRenderer(chrome = findChrome()): Promise<Renderer> {
  if (!chrome) throw new Error(NO_CHROME);
  const profile = mkdtempSync(join(tmpdir(), "kishtara-render-"));
  const child: ChildProcess = spawn(chrome, [
    "--headless", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    // Exact sRGB values, so brand colours in the PNG equal the HEX codes.
    "--force-color-profile=srgb", "--hide-scrollbars", "--disable-gpu", "--font-render-hinting=none",
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--mute-audio",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const cleanup = () => {
    child.kill();
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  };

  let ws: WebSocket;
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let err = "";
      const timer = setTimeout(() => reject(new Error("Chrome did not start within 20 seconds.")), 20_000);
      child.stderr!.setEncoding("utf8").on("data", (d: string) => {
        err += d;
        const found = err.match(/ws:\/\/\S+/);
        if (found) { clearTimeout(timer); resolve(found[0]); }
      });
      child.on("error", (e) => { clearTimeout(timer); reject(new Error(`Chrome could not start: ${e.message}`)); });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome stopped (exit ${code}): ${err.trim().slice(0, 300)}`)); });
    });
    ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error("Could not connect to Chrome.")); });
  } catch (error) {
    cleanup();
    throw error;
  }

  let seq = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data));
    const waiting = msg.id && pending.get(msg.id);
    if (!waiting) return;
    pending.delete(msg.id);
    msg.error ? waiting.reject(new Error(`Chrome: ${msg.error.message}`)) : waiting.resolve(msg.result);
  };
  ws.onclose = () => { for (const p of pending.values()) p.reject(new Error("Chrome closed unexpectedly.")); pending.clear(); };
  const send = (method: string, params: object = {}, sessionId?: string): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Chrome did not answer ${method} in time.`)); }, CALL_TIMEOUT);
      pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method: string, params: object = {}) => send(method, params, sessionId);
  // Slides carry no scripts; this keeps it that way even if text slipped through unescaped.
  await page("Emulation.setScriptExecutionDisabled", { value: true });
  const { frameTree } = await page("Page.getFrameTree");

  return {
    async render<M>(html: string, { width, height }: { width: number; height: number }, inspect: string, opts: { transparent?: boolean } = {}) {
      await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await page("Emulation.setDefaultBackgroundColorOverride", opts.transparent ? { color: { r: 0, g: 0, b: 0, a: 0 } } : {});
      await page("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
      const evaluated = await page("Runtime.evaluate", {
        expression: `(async () => { await Promise.all([...document.fonts].map((f) => f.load().catch(() => {}))); await document.fonts.ready; await Promise.all([...document.images].map((i) => i.decode().catch(() => {}))); return (${inspect})(); })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (evaluated.exceptionDetails) throw new Error(`Slide check failed: ${evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text}`);
      const shot = async (scale: number) => Buffer.from((await page("Page.captureScreenshot", { format: "png", captureBeyondViewport: false, clip: { x: 0, y: 0, width, height, scale } })).data, "base64");
      return { png: await shot(1), preview: await shot(0.4), measure: evaluated.result.value as M };
    },
    close() {
      try { ws.close(); } catch {}
      cleanup();
    },
  };
}
