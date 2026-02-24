#!/usr/bin/env node
// @ts-check
/**
 * TV Remote - Hands-free browser automation for streaming services
 * Uses AppleScript to control Chrome and cliclick for mouse input
 */

import { exec } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { writeFile, unlink, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { initTRPC } from "@trpc/server";
import { createCli } from "trpc-cli";
import dedent from "dedent";
import { z } from "zod";

const execAsync = promisify(exec);
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
let tempFileCounter = 0;

const __dirname = dirname(fileURLToPath(import.meta.url));
const VISION_SCRIPT = join(__dirname, "vision-detect.swift");

// ============================================================================
// Condition schemas for --precondition and --postcondition
// ============================================================================

// Conditions: playing, paused, fullscreen, not-fullscreen, url-changed, url:xxx, el:xxx
const ValidConditions = z.enum([
  "playing",
  "paused",
  "fullscreen",
  "not-fullscreen",
  "url-changed",
]);
const PrefixedCondition = z.string().regex(/^(url:|el:)/);
const ConditionSchema = z.union([ValidConditions, PrefixedCondition]);

// ============================================================================
// TVRemote - Core automation logic
// ============================================================================

class TVRemote {
  /** @returns {Promise<{ url: string, title: string, x: number, y: number, w: number, h: number }>} */
  async getChromeInfo() {
    const script = `tell application "Google Chrome"
  set currentURL to URL of active tab of front window
  set pageTitle to title of active tab of front window
  set winBounds to bounds of front window
  set winX to item 1 of winBounds
  set winY to item 2 of winBounds
  set winW to (item 3 of winBounds) - winX
  set winH to (item 4 of winBounds) - winY
  return "{\\"url\\": \\"" & currentURL & "\\", \\"title\\": \\"" & pageTitle & "\\", \\"x\\": " & winX & ", \\"y\\": " & winY & ", \\"w\\": " & winW & ", \\"h\\": " & winH & "}"
end tell`;
    const tmpFile = join(tmpdir(), `tv-remote-info-${Date.now()}-${tempFileCounter++}.scpt`);
    try {
      await writeFile(tmpFile, script, "utf-8");
      const { stdout } = await execAsync(`osascript "${tmpFile}"`, { timeout: 5000 });
      await unlink(tmpFile);
      return JSON.parse(stdout.trim());
    } catch (err) {
      try {
        await unlink(tmpFile);
      } catch {}
      throw new Error(`Chrome not accessible: ${/** @type {Error} */ (err).message}`);
    }
  }

  async focusChrome() {
    await execAsync("osascript -e 'tell application \"Google Chrome\" to activate'");
    // Wait for Chrome to actually become frontmost
    await sleep(300);
    // Verify Chrome is frontmost
    const { stdout } = await execAsync(
      "osascript -e 'tell application \"System Events\" to get name of first process whose frontmost is true'",
    );
    const frontmost = stdout.trim();
    if (frontmost !== "Google Chrome") {
      throw new Error(`Failed to focus Chrome. Frontmost app is: ${frontmost}`);
    }
  }

  /** Move mouse to center of Chrome window (prevents controls from staying visible) */
  async parkMouse() {
    const info = await this.getChromeInfo();
    const centerX = Math.round(info.x + info.w / 2);
    const centerY = Math.round(info.y + info.h / 2);
    await execAsync(`cliclick m:${centerX},${centerY}`);
  }

  /** Check fullscreen using JavaScript fullscreen API */
  async isFullscreen() {
    return await this.executeFunction(() => {
      return !!(
        document.fullscreenElement || /** @type {any} */ (document).webkitFullscreenElement
      );
    });
  }

  /** Check if video is playing (handles multiple videos, shadow DOM for BBC iPlayer etc) */
  async isVideoPlaying() {
    return await this.executeFunction(function () {
      /** @param {HTMLVideoElement} v */
      function checkVideo(v) {
        return { playing: !v.paused && !v.ended && v.readyState > 2, paused: v.paused };
      }
      /** @param {HTMLVideoElement} v */
      function hasContent(v) {
        // Video must have some content loaded (readyState > 0) or have a src
        return v.readyState > 0 || v.src || v.currentSrc;
      }
      /** @param {HTMLVideoElement} v */
      function isLikelyTrailer(v) {
        // Trailers are typically muted and short (< 3 mins)
        return v.muted && v.duration < 180;
      }
      // Check ALL video elements (Amazon has multiple, only one is the real player)
      var videos = document.querySelectorAll("video");
      /** @type {HTMLVideoElement | null} */
      var mainVideo = null;
      /** @type {HTMLVideoElement | null} */
      var trailerVideo = null;
      for (var i = 0; i < videos.length; i++) {
        var v = /** @type {HTMLVideoElement} */ (videos[i]);
        if (!hasContent(v)) continue;
        if (isLikelyTrailer(v)) {
          if (!trailerVideo) trailerVideo = v;
          continue;
        }
        if (!mainVideo) mainVideo = v;
        var status = checkVideo(v);
        if (status.playing) return status;
      }
      // Prefer main video over trailer
      var bestVideo = mainVideo || trailerVideo;
      if (bestVideo) {
        return checkVideo(bestVideo);
      }
      // BBC iPlayer uses nested shadow DOM: smp-toucan-player > shadowRoot > smp-playback > shadowRoot > video
      var toucan = document.querySelector("smp-toucan-player");
      if (toucan && toucan.shadowRoot) {
        var playback = toucan.shadowRoot.querySelector("smp-playback");
        if (playback && playback.shadowRoot) {
          var v = /** @type {HTMLVideoElement} */ (playback.shadowRoot.querySelector("video"));
          if (v && hasContent(v)) return checkVideo(v);
        }
      }
      return null;
    });
  }

  /** @type {<F extends (...args: any) => any>(fn: F, ...args: NoInfer<Parameters<F>>) => Promise<NoInfer<ReturnType<F>>>} */
  executeFunction = async (fn, ...args) => {
    const code = `JSON.stringify((${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(",")}))`;
    const string = await this.executeJs(code);
    return JSON.parse(string || "null");
  };

  /** Execute JavaScript in Chrome */
  async executeJs(/** @type {string} */ code) {
    const script = `tell application "Google Chrome"
  tell active tab of front window
    execute javascript ${JSON.stringify(code)}
  end tell
end tell`;
    const tmpFile = join(tmpdir(), `tv-remote-js-${Date.now()}-${tempFileCounter++}.scpt`);
    try {
      await writeFile(tmpFile, script, "utf-8");
      const { stdout } = await execAsync(`osascript "${tmpFile}"`, { timeout: 10000 });
      await unlink(tmpFile);
      return stdout.trim();
    } catch {
      try {
        await unlink(tmpFile);
      } catch {}
      return null;
    }
  }

  /** Check if element exists */
  async elementExists(/** @type {string} */ selector) {
    return await this.executeFunction((sel) => document.querySelector(sel) !== null, selector);
  }

  /**
   * Check a condition
   * @param {string} condition
   * @param {{ startUrl?: string }} ctx
   */
  async checkCondition(condition, ctx = {}) {
    if (condition === "playing") return (await this.isVideoPlaying())?.playing;
    if (condition === "paused") return (await this.isVideoPlaying())?.paused;
    if (condition === "fullscreen") return await this.isFullscreen();
    if (condition === "not-fullscreen") return !(await this.isFullscreen());
    if (condition === "url-changed") return (await this.getChromeInfo()).url !== ctx.startUrl;
    if (condition.startsWith("url:"))
      return (await this.getChromeInfo()).url.includes(condition.slice(4));
    if (condition.startsWith("el:")) return await this.elementExists(condition.slice(3));
    return true;
  }

  /**
   * Wait for conditions with timeout
   * @param {string[]} conditions
   * @param {{ timeout: number, startUrl?: string }} opts
   */
  async waitForConditions(conditions, opts) {
    if (conditions.length === 0) return { success: true };
    const start = Date.now();
    while (Date.now() - start < opts.timeout) {
      const results = await Promise.all(
        conditions.map(async (c) => ({ condition: c, met: await this.checkCondition(c, opts) })),
      );
      if (results.every((r) => r.met)) {
        return { success: true, elapsed: Date.now() - start, conditions: results };
      }
      await sleep(200);
    }
    const results = await Promise.all(
      conditions.map(async (c) => ({ condition: c, met: await this.checkCondition(c, opts) })),
    );
    return { success: false, timeout: opts.timeout, conditions: results };
  }

  /**
   * Waits for an element to become visible and then operates on it
   *
   * @param {{ selector: string, text?: string, exact?: boolean, nth?: number, timeout?: number, wiggleFirst?: boolean }} opts
   * @param {(el: HTMLElement) => string | void} operate
   */
  async operateOnElement(opts, operate) {
    const _opts = opts;
    const timeout = opts.timeout ?? 5000;
    const start = Date.now();

    // Wiggle mouse once at start if requested (to reveal hidden controls)
    if (opts.wiggleFirst) {
      await this.wiggleMouse();
    }

    /**
     * @param {typeof _opts} opts
     * @param {string} operateFnString
     * @returns {{success: false; reason: string} | {success: true; result: string}}
     */
    function doOperate(opts, operateFnString) {
      const operateFn = new Function("el", `return (${operateFnString})(el)`);
      try {
        let els = Array.from(document.querySelectorAll(opts.selector)).filter(function (e) {
          return "offsetParent" in e && e.offsetParent !== null;
        });
        if (opts.text) {
          const searchText = opts.text.toLowerCase();
          els = els.filter((e) => {
            const text = (e.getAttribute("aria-label") || e.textContent || "").trim();
            if (opts.exact) return text === opts.text;
            if (opts.text?.startsWith("/") && opts.text.endsWith("/")) {
              return new RegExp(opts.text.slice(1, -1), "i").test(text);
            }
            const lower = text.toLowerCase();
            return lower.includes(searchText);
          });
        }
        if (els.length === 0) return { success: false, reason: "No elements found" };
        if (typeof opts.nth === "number") {
          if (opts.nth < 0 || opts.nth >= els.length) {
            return {
              success: false,
              reason: "Index out of range: " + opts.nth + ". Length: " + els.length + ".",
            };
          }
          els = [els[opts.nth]];
        }
        if (els.length > 1) {
          return {
            success: false,
            reason:
              "Multiple elements found:\n" +
              els
                .map((e) =>
                  (e.getAttribute("aria-label") || e.textContent || "").substring(0, 40).trim(),
                )
                .join("\n"),
          };
        }
        const el = /** @type {HTMLElement} */ (els[0]);
        /* Check if element is actually visible (not covered by another element) */
        const rect = el.getBoundingClientRect();
        const centerX = rect.x + rect.width / 2;
        const centerY = rect.y + rect.height / 2;
        const topEl = document.elementFromPoint(centerX, centerY);
        if (topEl && !el.contains(topEl) && el !== topEl) {
          const coveringInfo = topEl.outerHTML.split(">")[0].trim() + " />";
          return {
            success: false,
            reason: "Element is covered by: " + coveringInfo,
          };
        }

        const result = operateFn(el);
        return { success: true, result };
      } catch (err) {
        return { success: false, reason: String(err) };
      }
    }

    /** @type {{success: boolean, reason?: string, result?: string}} */
    let result = { success: false, reason: "Not yet tried" };
    while (Date.now() - start < timeout) {
      result = await this.executeFunction(doOperate, opts, operate.toString());
      if (result?.success) {
        await this.parkMouse();
        return result;
      }
      await sleep(250);
    }

    const detail = Object.entries({ ...opts })
      .map((e) => `${e[0]}: ${JSON.stringify(e[1])}`)
      .join(", ");
    const error = new Error(`Timed out waiting for element: ${result.reason} (${detail})`);
    throw await this.addSnapshot(error);
  }

  async goto(/** @type {string} */ url) {
    const escaped = url.replace(/"/g, '\\"');
    const script = `tell application "Google Chrome" to set URL of active tab of front window to "${escaped}"`;
    await execAsync(`osascript -e '${script}'`);
    return { navigated: url };
  }

  async click(/** @type {number} */ x, /** @type {number} */ y) {
    await this.focusChrome();
    await execAsync(`cliclick c:${x},${y}`);
    await this.parkMouse();
    return { clicked: { x, y } };
  }

  async doubleClick(/** @type {number} */ x, /** @type {number} */ y) {
    await this.focusChrome();
    await sleep(200);
    await execAsync(`cliclick dc:${x},${y}`);
    await this.parkMouse();
    return { doubleClicked: { x, y } };
  }

  async pressKey(/** @type {string} */ key) {
    await this.focusChrome();
    await execAsync(`cliclick kp:${key}`);
    await this.parkMouse();
    return { pressed: key };
  }

  async typeText(/** @type {string} */ text) {
    await this.focusChrome();
    await execAsync(`cliclick t:${text}`);
    await this.parkMouse();
    return { typed: text };
  }

  async detectText() {
    // Get Chrome window position to determine which display to capture
    const chromeInfo = await this.getChromeInfo();
    const { stdout } = await execAsync(
      `${VISION_SCRIPT} capture --window-x ${chromeInfo.x} --window-y ${chromeInfo.y}`,
      {
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    return JSON.parse(stdout);
  }

  /** Get accessibility snapshot (checks elementFromPoint to detect covered elements) */
  snapshot() {
    return this.executeFunction(() => {
      /** @type {{role: string, name: string, x: number, y: number, covered?: string, href?: string}[]} */
      const els = [];
      /** @type {HTMLElement[]} */
      const queryResult = /** @type {HTMLElement[]} */ Array.from(
        document.querySelectorAll("a,button,input,select,textarea,[role],[aria-label],video"),
      );
      queryResult.forEach((el) => {
        if (el.offsetParent === null && el.tagName !== "INPUT") return;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        const role =
          el.getAttribute("role") ||
          /** @type {Record<string, string>} */ ({
            A: "link",
            BUTTON: "button",
            INPUT: "textbox",
            SELECT: "combobox",
            VIDEO: "video",
          })[el.tagName] ||
          "generic";
        const name =
          el.getAttribute("aria-label") ||
          el.getAttribute("alt") ||
          el.getAttribute("title") ||
          (el.textContent || "").trim().substring(0, 60);
        if (!name) return;
        const centerX = rect.x + rect.width / 2;
        const centerY = rect.y + rect.height / 2;
        /** @type {{role: string, name: string, x: number, y: number, covered?: string, href?: string}} */
        const entry = {
          role,
          name: name.replace(/\s+/g, " ").substring(0, 80),
          x: Math.round(centerX),
          y: Math.round(centerY),
        };
        // Include href for links (useful for navigating directly)
        if (el.tagName === "A") {
          const href = /** @type {HTMLAnchorElement} */ (el).href;
          if (href && !href.startsWith("javascript:")) {
            entry.href = href;
          }
        }
        // Check if element is covered by another element
        const topEl = document.elementFromPoint(centerX, centerY);
        if (topEl && !el.contains(topEl) && el !== topEl) {
          const tag = topEl.tagName.toLowerCase();
          // className can be SVGAnimatedString on SVG elements, so convert to string first
          const clsName = typeof topEl.className === "string" ? topEl.className : "";
          const cls = clsName ? "." + clsName.split(" ")[0] : "";
          entry.covered = tag + cls;
        }
        els.push(entry);
      });
      return els;
    });
  }

  async printSnapshot() {
    const elements = await this.snapshot();
    return elements
      .map(
        (
          /** @type {{role: string, name: string, x: number, y: number, covered?: string, href?: string}} */ e,
        ) => {
          let line = `${e.role}: "${e.name}" [${e.x},${e.y}]`;
          if (e.href) line += ` -> ${e.href}`;
          if (e.covered) line += ` COVERED BY ${e.covered}`;
          return line;
        },
      )
      .join("\n");
  }

  /** Add page snapshot to error message (with deduplication) */
  async addSnapshot(/** @type {Error} */ error) {
    if (error.message.includes("Current page snapshot:")) {
      return error; // Already has snapshot
    }
    const [info, videoStatus, fullscreen, snapshot] = await Promise.all([
      this.getChromeInfo(),
      this.isVideoPlaying(),
      this.isFullscreen(),
      this.printSnapshot(),
    ]);
    const header = [
      `URL: ${info.url}`,
      `Video: ${videoStatus?.playing ? "PLAYING" : videoStatus?.paused ? "PAUSED" : "none"}`,
      `Fullscreen: ${fullscreen ? "YES" : "no"}`,
    ].join(" | ");
    error.message += `\n\n${header}\n\nElements:\n${snapshot}`;
    return error;
  }

  /** Wiggle mouse to reveal hidden video controls (no wait - caller handles waiting) */
  async wiggleMouse() {
    const info = await this.getChromeInfo();
    const centerX = Math.round(info.x + info.w / 2);
    const bottomY = Math.round(info.y + info.h - 100); // Near bottom where controls usually are
    // Move to bottom center, then wiggle slightly
    await execAsync(`cliclick m:${centerX},${bottomY}`);
    await sleep(50);
    await execAsync(`cliclick m:${centerX + 20},${bottomY}`);
    await sleep(50);
    await execAsync(`cliclick m:${centerX - 20},${bottomY}`);
  }
}

// ============================================================================
// Playback control methods (extracted for explicit method selection)
// ============================================================================

const PlayMethods = /** @type {const} */ ([
  "media-key",
  "space",
  "k-key",
  "play-button",
  "click-video",
]);
const PauseMethods = /** @type {const} */ ([
  "media-key",
  "space",
  "k-key",
  "pause-button",
  "click-video",
]);
const FullscreenMethods = /** @type {const} */ (["f-key", "F11", "double-click", "ui-button"]);

const PlayMethodSchema = z.enum(PlayMethods);
const PauseMethodSchema = z.enum(PauseMethods);
const FullscreenMethodSchema = z.enum(FullscreenMethods);

/**
 * @param {TVRemote} remote
 * @param {{ delay?: number, methods?: (typeof PlayMethods)[number][] }} opts
 */
async function doPlay(remote, opts = {}) {
  const delay = opts.delay ?? 100;
  const selectedMethods = opts.methods ?? [...PlayMethods];

  const videoStatus = await remote.isVideoPlaying();
  if (!videoStatus) {
    throw await remote.addSnapshot(new Error("No video found on page"));
  }
  if (videoStatus.playing) {
    return { playing: true, method: "already-playing" };
  }

  await remote.focusChrome();

  const info = await remote.getChromeInfo();
  const centerX = Math.round(info.x + info.w / 2);
  const centerY = Math.round(info.y + info.h / 2);

  /** @type {Record<(typeof PlayMethods)[number], () => Promise<unknown>>} */
  const allMethods = {
    "media-key": () => remote.pressKey("play-pause"),
    space: () => remote.pressKey("space"),
    "k-key": () => remote.typeText("k"),
    "play-button": () =>
      remote.operateOnElement(
        {
          selector: "button",
          text: "/^play$|play video|resume/i",
          timeout: 1000,
          wiggleFirst: true,
        },
        (el) => el.click(),
      ),
    "click-video": () => remote.click(centerX, centerY),
  };

  for (const name of selectedMethods) {
    const action = allMethods[name];
    if (!action) continue;
    try {
      await action();
    } catch {
      // Method failed (e.g., button not found), continue to next
      continue;
    }
    await sleep(delay);
    const status = await remote.isVideoPlaying();
    if (status?.playing) {
      return { playing: true, method: name };
    }
  }

  throw await remote.addSnapshot(
    new Error(`Failed to play video. Tried: ${selectedMethods.join(", ")}`),
  );
}

/**
 * @param {TVRemote} remote
 * @param {{ delay?: number, methods?: (typeof PauseMethods)[number][] }} opts
 */
async function doPause(remote, opts = {}) {
  const delay = opts.delay ?? 100;
  const selectedMethods = opts.methods ?? [...PauseMethods];

  const videoStatus = await remote.isVideoPlaying();
  if (!videoStatus) {
    throw await remote.addSnapshot(new Error("No video found on page"));
  }
  if (videoStatus.paused) {
    return { paused: true, method: "already-paused" };
  }

  await remote.focusChrome();

  const info = await remote.getChromeInfo();
  const centerX = Math.round(info.x + info.w / 2);
  const centerY = Math.round(info.y + info.h / 2);

  /** @type {Record<(typeof PauseMethods)[number], () => Promise<unknown>>} */
  const allMethods = {
    "media-key": () => remote.pressKey("play-pause"),
    space: () => remote.pressKey("space"),
    "k-key": () => remote.typeText("k"),
    "pause-button": () =>
      remote.operateOnElement(
        { selector: "button", text: "/^pause$|pause video/i", timeout: 1000, wiggleFirst: true },
        (el) => el.click(),
      ),
    "click-video": () => remote.click(centerX, centerY),
  };

  for (const name of selectedMethods) {
    const action = allMethods[name];
    if (!action) continue;
    try {
      await action();
    } catch {
      // Method failed (e.g., button not found), continue to next
      continue;
    }
    await sleep(delay);
    const status = await remote.isVideoPlaying();
    if (status?.paused) {
      return { paused: true, method: name };
    }
  }

  throw await remote.addSnapshot(
    new Error(`Failed to pause video. Tried: ${selectedMethods.join(", ")}`),
  );
}

/**
 * @param {TVRemote} remote
 * @param {{ delay?: number, methods?: (typeof FullscreenMethods)[number][] }} opts
 */
async function doFullscreen(remote, opts = {}) {
  const delay = opts.delay ?? 500; // Needs longer delay for fullscreen animation + OCR check
  const selectedMethods = opts.methods ?? [...FullscreenMethods];

  // Check if already fullscreen
  if (await remote.isFullscreen()) {
    return { fullscreen: true, method: "already-fullscreen" };
  }

  // Remember if video was playing (to restore state if double-click pauses it)
  const videoStatus = await remote.isVideoPlaying();
  if (!videoStatus) {
    throw await remote.addSnapshot(new Error("No video found on page"));
  }
  const wasPlaying = videoStatus.playing;

  // Focus Chrome window first
  await remote.focusChrome();

  // Get window info for double-click coordinates
  const info = await remote.getChromeInfo();
  const centerX = Math.round(info.x + info.w / 2);
  const centerY = Math.round(info.y + info.h / 2);

  /** @type {Record<(typeof FullscreenMethods)[number], () => Promise<unknown>>} */
  const allMethods = {
    "f-key": () => remote.typeText("f"),
    F11: () => remote.pressKey("f11"),
    "double-click": () => remote.doubleClick(centerX, centerY),
    "ui-button": () =>
      remote.operateOnElement(
        {
          selector: "button",
          text: "/fullscreen|full screen|expand/",
          timeout: 1000,
          wiggleFirst: true,
        },
        (el) => el.click(),
      ),
  };

  /** @type {string | null} */
  let successMethod = null;
  try {
    for (const name of selectedMethods) {
      const action = allMethods[name];
      if (!action) continue;
      try {
        await action();
      } catch {
        // Method failed (e.g., button not found), continue to next
        continue;
      }
      await sleep(delay);
      if (await remote.isFullscreen()) {
        successMethod = name;
        break;
      }
    }
  } finally {
    // Restore play/pause state if it changed
    const currentStatus = await remote.isVideoPlaying();
    if (currentStatus) {
      const isNowPlaying = currentStatus.playing;
      if (wasPlaying && !isNowPlaying) {
        await remote.pressKey("space");
      } else if (!wasPlaying && isNowPlaying) {
        await remote.pressKey("space");
      }
    }
  }

  if (successMethod) {
    return { fullscreen: true, method: successMethod };
  }

  throw await remote.addSnapshot(
    new Error(`Failed to enter fullscreen. Tried: ${selectedMethods.join(", ")}`),
  );
}

// ============================================================================
// tRPC Router
// ============================================================================

/** @typedef {import('trpc-cli').TrpcCliMeta} TrpcCliMeta */
const t = initTRPC.meta().create();
const remote = new TVRemote();

// Procedure with condition support - input is merged with any additional .input() calls
const conditionProcedure = t.procedure
  .input(
    z.object({
      precondition: z
        .array(ConditionSchema)
        .optional()
        .describe("Conditions that must be true before action"),
      postcondition: z
        .array(ConditionSchema)
        .optional()
        .describe("Conditions to wait for after action"),
      timeout: z.number().default(5000).describe("Timeout for postconditions in ms"),
    }),
  )
  .use(async ({ input, next, ctx }) => {
    const preconditions = input.precondition || [];
    const postconditions = input.postcondition || [];
    const timeout = input.timeout;
    const startUrl = (await remote.getChromeInfo()).url;

    // Check preconditions (short timeout, fail fast)
    if (preconditions.length > 0) {
      const precheck = await remote.waitForConditions(preconditions, { timeout: 500, startUrl });
      if (!precheck.success) {
        const failed = preconditions.filter((_, i) => !precheck.conditions?.[i]?.met);
        throw await remote.addSnapshot(new Error(`Precondition not met: ${failed.join(", ")}`));
      }
    }

    // Run the actual procedure with startUrl in context
    const result = await next({ ctx: { ...ctx, startUrl } });

    // Check postconditions if the action succeeded
    if (postconditions.length > 0 && result.ok) {
      const postcheck = await remote.waitForConditions(postconditions, { timeout, startUrl });
      if (!postcheck.success) {
        const failed = postconditions.filter((_, i) => !postcheck.conditions?.[i]?.met);
        throw await remote.addSnapshot(new Error(`Postcondition not met: ${failed.join(", ")}`));
      }
      // Merge postcondition results with the procedure result
      return {
        ...result,
        data: { .../** @type {{}} */ (result.data), ...postcheck },
      };
    }

    return result;
  });

const router = t.router({
  // Navigation
  goto: conditionProcedure
    .meta({ description: "Navigate to URL" })
    .input(
      z.object({
        url: z.string().describe("URL to navigate to"),
      }),
    )
    .mutation(({ input }) => remote.goto(input.url)),

  // Clicking - coordinates
  clickCoordinates: conditionProcedure
    .meta({ description: "Click at screen coordinates" })
    .input(
      z.object({
        x: z.number().describe("X coordinate"),
        y: z.number().describe("Y coordinate"),
        double: z.boolean().optional().describe("Double-click instead of single click"),
      }),
    )
    .mutation(async ({ input }) => {
      const clickResult = input.double
        ? await remote.doubleClick(input.x, input.y)
        : await remote.click(input.x, input.y);
      return { ...clickResult, success: true };
    }),

  // Clicking - by text/selector
  click: conditionProcedure
    .meta({ description: "Click element by CSS selector and/or text filter" })
    .input(
      z
        .object({
          selector: z.string().default("a,button,[role=button]").describe("CSS selector"),
          text: z.string().optional().describe("Filter by text content or aria-label"),
          exact: z.boolean().default(false).describe("Require exact text match"),
          nth: z.number().optional().describe("Click nth match (0-indexed) when multiple found"),
          wait: z.number().default(5000).describe("Max time (ms) to wait for element"),
        })
        .refine((data) => data.selector || data.text, {
          message: "At least one of --selector or --text is required",
        }),
    )
    .mutation(({ input }) => remote.operateOnElement(input, (el) => el.click())),

  // Scroll element into view
  scroll: conditionProcedure
    .meta({ description: "Scroll an element into view by CSS selector and/or text filter" })
    .input(
      z
        .object({
          selector: z.string().default("*").describe("CSS selector"),
          text: z.string().optional().describe("Filter by text content or aria-label"),
          exact: z.boolean().default(false).describe("Require exact text match"),
          nth: z
            .number()
            .optional()
            .describe("Scroll to nth match (0-indexed) when multiple found"),
          wait: z.number().default(5000).describe("Max time (ms) to wait for element"),
        })
        .refine((data) => data.selector || data.text, {
          message: "At least one of --selector or --text is required",
        }),
    )
    .mutation(async ({ input }) => {
      const result = await remote.operateOnElement(input, (el) => {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        return "scrolled";
      });
      return { success: true, scrolled: result.result };
    }),

  // Get text from element
  getText: t.procedure
    .meta({ description: "Get text content from an element by CSS selector and/or text filter" })
    .input(
      z
        .object({
          selector: z.string().default("*").describe("CSS selector"),
          text: z.string().optional().describe("Filter by text content or aria-label"),
          exact: z.boolean().default(false).describe("Require exact text match"),
          nth: z.number().optional().describe("Get nth match (0-indexed) when multiple found"),
          wait: z.number().default(5000).describe("Max time (ms) to wait for element"),
        })
        .refine((data) => data.selector || data.text, {
          message: "At least one of --selector or --text is required",
        }),
    )
    .query(async ({ input }) => {
      const result = await remote.operateOnElement(input, (el) => {
        return el.getAttribute("aria-label") || el.textContent || "";
      });
      const text = result.result?.trim() || "";
      console.log(text);
      return { text };
    }),

  // Keyboard
  key: conditionProcedure
    .meta({ description: "Press a key (space, return, esc, f11, arrow-up, arrow-down, etc.)" })
    .input(
      z.object({
        key: z.string().describe("Key name"),
      }),
    )
    .mutation(({ input }) => remote.pressKey(input.key)),

  fullscreen: t.procedure
    .meta({
      description:
        "Enter fullscreen mode (tries multiple methods: f key, F11, double-click, UI button)",
    })
    .input(
      z
        .object({
          delay: z.number().default(500).describe("Delay between attempts in ms"),
          methods: z
            .array(FullscreenMethodSchema)
            .optional()
            .describe("Methods to try (default: all)"),
        })
        .optional(),
    )
    .mutation(({ input }) =>
      doFullscreen(remote, { delay: input?.delay, methods: input?.methods }),
    ),

  play: t.procedure
    .meta({
      description:
        "Play video (tries multiple methods: media key, space, k, click play button, click video)",
    })
    .input(
      z
        .object({
          delay: z.number().default(100).describe("Delay between attempts in ms"),
          methods: z.array(PlayMethodSchema).optional().describe("Methods to try (default: all)"),
        })
        .optional(),
    )
    .mutation(({ input }) => doPlay(remote, { delay: input?.delay, methods: input?.methods })),

  pause: t.procedure
    .meta({
      description:
        "Pause video (tries multiple methods: media key, space, k, click pause button, click video)",
    })
    .input(
      z
        .object({
          delay: z.number().default(100).describe("Delay between attempts in ms"),
          methods: z.array(PauseMethodSchema).optional().describe("Methods to try (default: all)"),
        })
        .optional(),
    )
    .mutation(({ input }) => doPause(remote, { delay: input?.delay, methods: input?.methods })),

  type: conditionProcedure
    .meta({ description: "Type text (for keyboard shortcuts like 'f' for fullscreen)" })
    .input(
      z.object({
        text: z.string().describe("Text to type"),
      }),
    )
    .mutation(({ input }) => remote.typeText(input.text)),

  "check-playing": t.procedure
    .meta({ description: "Wait for video to be playing (up to timeout, shows snapshot if not)" })
    .input(
      z
        .object({
          timeout: z.number().default(5000).describe("Timeout in ms"),
        })
        .optional(),
    )
    .query(async ({ input }) => {
      const timeout = input?.timeout ?? 5000;
      const result = await remote.waitForConditions(["playing"], { timeout });
      if (!result.success) {
        throw await remote.addSnapshot(new Error("Video is not playing"));
      }
      return { playing: true };
    }),

  // Accessibility + status combined
  snapshot: t.procedure
    .meta({ description: "Show page info, video status, and interactive elements" })
    .query(async () => {
      const [info, videoStatus, fullscreen, elements] = await Promise.all([
        remote.getChromeInfo(),
        remote.isVideoPlaying(),
        remote.isFullscreen(),
        remote.snapshot(),
      ]);
      const lines = [
        `URL: ${info.url}`,
        `Title: ${info.title}`,
        `Video: ${videoStatus?.playing ? "PLAYING" : videoStatus?.paused ? "PAUSED" : "none"}`,
        `Fullscreen: ${fullscreen ? "YES" : "no"}`,
        ``,
        ...elements.map(
          (
            /** @type {{role: string, name: string, x: number, y: number, covered?: string, href?: string}} */ e,
          ) => {
            let line = `${e.role}: "${e.name}" [${e.x},${e.y}]`;
            if (e.href) line += ` -> ${e.href}`;
            if (e.covered) line += ` COVERED BY ${e.covered}`;
            return line;
          },
        ),
      ];
      console.log(lines.join("\n"));
      return { url: info.url, videoStatus, fullscreen, elements: elements.length };
    }),

  // OCR (legacy, less reliable)
  detect: t.procedure
    .meta({ description: "Detect text on screen using OCR (less reliable than snapshot)" })
    .query(async () => {
      const result = await remote.detectText();
      return result.elements?.slice(0, 20) || [];
    }),

  // Calibration
  calibrate: t.procedure
    .meta({ description: "Open calibration page to test click accuracy" })
    .mutation(() => {
      const calibratePath = join(__dirname, "calibrate.html");
      return remote.goto(`file://${calibratePath}`);
    }),

  // Trackpad server
  serve: t.procedure
    .meta({ description: "Start trackpad web server (open on phone to use as remote)" })
    .input(
      z
        .object({
          port: z.number().default(8787).describe("Port to listen on"),
        })
        .optional(),
    )
    .mutation(async ({ input }) => {
      const port = input?.port ?? 8787;
      await startTrackpadServer(port);
      return { port };
    }),
});

// ============================================================================
// Trackpad HTTP Server
// ============================================================================

/** @param {number} port */
async function startTrackpadServer(port) {
  /** @type {{ x: number, y: number }} */
  let mousePos = { x: 960, y: 540 }; // Start near center

  // Get initial mouse position from Chrome window
  try {
    const info = await remote.getChromeInfo();
    mousePos = { x: Math.round(info.x + info.w / 2), y: Math.round(info.y + info.h / 2) };
  } catch {}

  /** @param {import("node:http").IncomingMessage} req */
  async function readBody(req) {
    const chunks = /** @type {Buffer[]} */ ([]);
    for await (const chunk of req) chunks.push(/** @type {Buffer} */ (chunk));
    return JSON.parse(Buffer.concat(chunks).toString());
  }

  const server = createServer(async (req, res) => {
    // CORS
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://localhost:${port}`);
    const path = url.pathname;

    // Serve trackpad HTML
    if (path === "/" || path === "/index.html") {
      try {
        const html = await readFile(join(__dirname, "trackpad.html"), "utf-8");
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(html);
      } catch (e) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Failed to read trackpad.html" }));
      }
      return;
    }

    // API endpoints
    const json = (/** @type {any} */ data) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    try {
      if (path === "/api/ping") {
        json({ ok: true });
        return;
      }

      if (path === "/api/move") {
        const body = await readBody(req);
        const dx = body.dx || 0;
        const dy = body.dy || 0;
        mousePos.x = Math.max(0, Math.round(mousePos.x + dx));
        mousePos.y = Math.max(0, Math.round(mousePos.y + dy));
        await execAsync(`cliclick m:${mousePos.x},${mousePos.y}`);
        json({ ok: true, x: mousePos.x, y: mousePos.y });
        return;
      }

      if (path === "/api/click") {
        await execAsync(`cliclick c:${mousePos.x},${mousePos.y}`);
        json({ ok: true });
        return;
      }

      if (path === "/api/double-click") {
        await execAsync(`cliclick dc:${mousePos.x},${mousePos.y}`);
        json({ ok: true });
        return;
      }

      if (path === "/api/playpause") {
        const status = await remote.isVideoPlaying();
        if (status?.playing) {
          const result = await doPause(remote);
          json({ ok: true, result });
        } else {
          const result = await doPlay(remote);
          json({ ok: true, result });
        }
        return;
      }

      if (path === "/api/play") {
        const result = await doPlay(remote);
        json({ ok: true, result });
        return;
      }

      if (path === "/api/pause") {
        const result = await doPause(remote);
        json({ ok: true, result });
        return;
      }

      if (path === "/api/type") {
        const body = await readBody(req);
        await remote.focusChrome();
        await remote.typeText(body.text);
        json({ ok: true });
        return;
      }

      if (path === "/api/key") {
        const body = await readBody(req);
        await remote.focusChrome();
        await execAsync(`cliclick kp:${body.key}`);
        json({ ok: true });
        return;
      }

      if (path === "/api/seek") {
        const body = await readBody(req);
        const seconds = body.seconds || 0;
        const result = await remote.executeFunction((/** @type {number} */ secs) => {
          const video = document.querySelector("video");
          if (video) {
            video.currentTime = Math.max(0, video.currentTime + secs);
            return { time: Math.floor(video.currentTime) };
          }
          return null;
        }, seconds);
        json({ ok: true, result });
        return;
      }

      if (path === "/api/volume") {
        const body = await readBody(req);
        const pct = Math.max(0, Math.min(100, body.percent || 0));
        await remote.executeFunction((/** @type {number} */ vol) => {
          const video = document.querySelector("video");
          if (video) video.volume = vol / 100;
        }, pct);
        json({ ok: true, volume: pct });
        return;
      }

      if (path === "/api/fullscreen") {
        const result = await doFullscreen(remote);
        json({ ok: true, result });
        return;
      }

      if (path === "/api/refresh") {
        await execAsync(
          `osascript -e 'tell application "Google Chrome" to tell active tab of front window to reload'`,
        );
        // Wait for page to reload, then re-enter fullscreen and play
        await sleep(4000);
        try {
          await doFullscreen(remote);
        } catch {}
        try {
          await doPlay(remote);
        } catch {}
        json({ ok: true });
        return;
      }

      if (path === "/api/snapshot") {
        const [info, videoStatus, fullscreen] = await Promise.all([
          remote.getChromeInfo(),
          remote.isVideoPlaying(),
          remote.isFullscreen(),
        ]);
        json({
          ok: true,
          result: {
            url: info.url,
            title: info.title,
            playing: videoStatus?.playing || false,
            fullscreen,
          },
        });
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Not found" }));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(/** @type {Error} */ (e).message) }));
    }
  });

  return new Promise((resolve, reject) => {
    server.listen(port, "0.0.0.0", () => {
      console.log(`Trackpad server running on http://0.0.0.0:${port}`);
      // Keep process alive
      resolve(
        new Promise(() => {
          /* never resolves - server runs forever */
        }),
      );
    });
    server.on("error", reject);
  });
}

// ============================================================================
// CLI
// ============================================================================

const cli = createCli({
  router,
  name: "tv-remote",
  description: "Hands-free TV browser automation for streaming services",
  version: "2.0.0",
});

cli.run();
