import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const BAR = 72;
const FPS = 25;
/** Longest pause kept while nothing was asked to hold, so waiting for the app does not show. */
const MAX_IDLE = 0.28;

/** Records a page scene by scene, with a visible pointer and a caption bar below the app. */
export class Recorder {
  scenes = [];
  constructor(page, size, directory) { Object.assign(this, { page, size, directory, x: size.width / 2, y: size.height / 2 }); }

  async open() {
    this.cdp = await this.page.context().newCDPSession(this.page);
    this.cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      if (this.frames) this.frames.push({ data, at: metadata.timestamp, hold: 0 });
      void this.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
    });
    await this.page.addInitScript(() => {
      const draw = () => {
        const pointer = document.createElement("div");
        pointer.id = "media-pointer";
        pointer.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24"><path d="M5 2l14 11-6.5 1L9 20.5z" fill="#111827" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
        pointer.style.cssText = "position:fixed;left:-5px;top:-2px;z-index:2147483647;pointer-events:none;display:none";
        document.documentElement.append(pointer);
        document.addEventListener("mousemove", (event) => { pointer.style.display = "block"; pointer.style.transform = `translate(${event.clientX}px,${event.clientY}px)`; }, true);
      };
      if (document.documentElement) draw(); else document.addEventListener("DOMContentLoaded", draw);
    });
  }

  async scene(title, text, run) {
    await this.page.mouse.move(this.x + 1, this.y);
    this.frames = [];
    await this.cdp.send("Page.startScreencast", { format: "jpeg", quality: 95, maxWidth: this.size.width, maxHeight: this.size.height });
    await this.hold(0.7);
    await run();
    await this.page.waitForTimeout(250);
    await this.cdp.send("Page.stopScreencast");
    this.scenes.push({ title, text, frames: this.frames });
    this.frames = null;
  }

  /** Keeps what is on screen visible for some seconds of the final video. */
  async hold(seconds) {
    await this.page.waitForTimeout(300);
    const last = this.frames?.at(-1);
    if (last) last.hold += seconds;
  }

  async move(x, y) {
    const steps = Math.max(8, Math.min(22, Math.round(Math.hypot(x - this.x, y - this.y) / 28)));
    const from = { x: this.x, y: this.y };
    for (let step = 1; step <= steps; step += 1) {
      const eased = 1 - (1 - step / steps) ** 3;
      await this.page.mouse.move(from.x + (x - from.x) * eased, from.y + (y - from.y) * eased);
      await this.page.waitForTimeout(16);
    }
    Object.assign(this, { x, y });
  }

  async click(locator) {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    await this.move(box.x + Math.min(box.width / 2, 90), box.y + Math.min(box.height / 2, 60));
    await this.hold(0.25);
    await this.page.mouse.down();
    await this.page.mouse.up();
  }

  async type(locator, text) {
    await this.click(locator);
    await locator.pressSequentially(text, { delay: 28 });
  }

  /** Writes demo.mp4 and demo.gif to the folder and returns the video length. */
  async save(output) {
    const caption = await this.page.context().newPage();
    await caption.setViewportSize({ width: this.size.width, height: BAR });
    const lines = ["ffconcat version 1.0"];
    const captions = ["ffconcat version 1.0"];
    let total = 0;
    for (const [index, scene] of this.scenes.entries()) {
      const folder = path.join(this.directory, `scene-${index}`);
      await mkdir(folder, { recursive: true });
      await caption.setContent(`<style>body{margin:0;height:${BAR}px;background:#0f172a;color:#fff;font:500 20px Inter,-apple-system,"Segoe UI",sans-serif;display:flex;align-items:center;gap:14px;padding:0 32px;box-sizing:border-box}i{font-style:normal;background:#6554c0;border-radius:50%;width:34px;height:34px;display:grid;place-items:center;font-weight:700;font-size:16px}b{font-size:22px}span{color:#cbd5e1;flex:1}u{display:block;width:26px;height:4px;border-radius:2px;background:#334155}u.on{background:#8777d9}div{display:flex;gap:6px}</style><i>${index + 1}</i><b>${scene.title}</b><span>${scene.text}</span><div>${this.scenes.map((_, step) => `<u class="${step <= index ? "on" : ""}"></u>`).join("")}</div>`);
      const bar = path.join(folder, "caption.png");
      await caption.screenshot({ path: bar });
      let length = 0;
      for (const [number, frame] of scene.frames.entries()) {
        const file = path.join(folder, `${number}.jpg`);
        await writeFile(file, Buffer.from(frame.data, "base64"));
        const gap = (scene.frames[number + 1]?.at ?? frame.at) - frame.at;
        const duration = Math.max(0.001, Math.min(gap, MAX_IDLE) + frame.hold);
        lines.push(`file '${file}'`, `duration ${duration.toFixed(4)}`);
        length += duration;
      }
      captions.push(`file '${bar}'`, `duration ${length.toFixed(4)}`);
      total += length;
    }
    await caption.close();
    // ffmpeg ignores the last duration unless the file is repeated.
    for (const list of [lines, captions]) list.push(list.at(-2));
    const [video, bars] = [path.join(this.directory, "video.txt"), path.join(this.directory, "captions.txt")];
    await writeFile(video, lines.join("\n"));
    await writeFile(bars, captions.join("\n"));
    const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
    const mp4 = path.join(output, "demo.mp4");
    ffmpeg("-f", "concat", "-safe", "0", "-i", video, "-f", "concat", "-safe", "0", "-i", bars,
      "-filter_complex", `[0:v]fps=${FPS},scale=${this.size.width}:${this.size.height},setsar=1[a];[1:v]fps=${FPS},scale=${this.size.width}:${BAR},setsar=1[b];[a][b]vstack,format=yuv420p`,
      "-t", total.toFixed(2), "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-movflags", "+faststart", mp4);
    ffmpeg("-i", mp4, "-filter_complex", "fps=10,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle", path.join(output, "demo.gif"));
    return total;
  }
}
