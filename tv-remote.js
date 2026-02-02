#!/usr/bin/env node
// @ts-check
/**
 * TV Remote - Hands-free browser automation for streaming services
 * Uses AppleScript to control Chrome and cliclick for mouse input
 */

import { execSync } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { initTRPC } from "@trpc/server";
import { createCli } from "trpc-cli";
import dedent from "dedent";
import { z } from "zod";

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
  /** @returns {{ url: string, title: string, x: number, y: number, w: number, h: number }} */
  getChromeInfo() {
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
    const tmpFile = join(tmpdir(), `tv-remote-info-${Date.now()}.scpt`);
    try {
      writeFileSync(tmpFile, script, "utf-8");
      const result = execSync(`osascript "${tmpFile}"`, { encoding: "utf-8", timeout: 5000 });
      unlinkSync(tmpFile);
      return JSON.parse(result.trim());
    } catch (err) {
      try {
        unlinkSync(tmpFile);
      } catch {}
      throw new Error(`Chrome not accessible: ${/** @type {Error} */ (err).message}`);
    }
  }

  focusChrome() {
    execSync("osascript -e 'tell application \"Google Chrome\" to activate'");
    // Wait for Chrome to actually become frontmost
    execSync("sleep 0.3");
    // Verify Chrome is frontmost
    const frontmost = execSync(
      "osascript -e 'tell application \"System Events\" to get name of first process whose frontmost is true'",
      { encoding: "utf-8" },
    ).trim();
    if (frontmost !== "Google Chrome") {
      throw new Error(`Failed to focus Chrome. Frontmost app is: ${frontmost}`);
    }
  }

  /** Check fullscreen by detecting menu bar presence */
  isFullscreen() {
    try {
      const result = this.detectText();
      const menuBarItems = (result.elements || []).filter(
        (/** @type {{y: number}} */ e) => e.y < 50,
      );
      return menuBarItems.length === 0;
    } catch {
      return false;
    }
  }

  /** Check if video is playing */
  isVideoPlaying() {
    // const code = `(function(){var v=document.querySelector('video');if(!v)return JSON.stringify({playing:false});return JSON.stringify({playing:!v.paused&&!v.ended&&v.readyState>2,paused:v.paused})})()`;
    return this.executeFunction(function () {
      var v = document.querySelector("video");
      if (!v) return { playing: false };
      return { playing: !v.paused && !v.ended && v.readyState > 2, paused: v.paused };
    });
  }

  /** @type {<F extends (...args: any) => any>(fn: F, ...args: NoInfer<Parameters<F>>) => NoInfer<ReturnType<F>>} */
  executeFunction = (fn, ...args) => {
    const code = `JSON.stringify((${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(",")}))`;
    const string = this.executeJs(code);
    return JSON.parse(string || "null");
  };

  /** Execute JavaScript in Chrome */
  executeJs(/** @type {string} */ code) {
    const script = `tell application "Google Chrome"
  tell active tab of front window
    execute javascript ${JSON.stringify(code)}
  end tell
end tell`;
    const tmpFile = join(tmpdir(), `tv-remote-js-${Date.now()}.scpt`);
    try {
      writeFileSync(tmpFile, script, "utf-8");
      const result = execSync(`osascript "${tmpFile}"`, { encoding: "utf-8", timeout: 10000 });
      unlinkSync(tmpFile);
      return result.trim();
    } catch {
      try {
        unlinkSync(tmpFile);
      } catch {}
      return null;
    }
  }

  /** Check if element exists */
  elementExists(/** @type {string} */ selector) {
    return this.executeFunction(
      (sel) => document.querySelector(sel) !== null,
      selector,
    );
  }

  /**
   * Check a condition
   * @param {string} condition
   * @param {{ startUrl?: string }} ctx
   */
  checkCondition(condition, ctx = {}) {
    if (condition === "playing") return this.isVideoPlaying().playing;
    if (condition === "paused") return this.isVideoPlaying().paused;
    if (condition === "fullscreen") return this.isFullscreen();
    if (condition === "not-fullscreen") return !this.isFullscreen();
    if (condition === "url-changed") return this.getChromeInfo().url !== ctx.startUrl;
    if (condition.startsWith("url:")) return this.getChromeInfo().url.includes(condition.slice(4));
    if (condition.startsWith("el:")) return this.elementExists(condition.slice(3));
    return true;
  }

  /**
   * Wait for conditions with timeout
   * @param {string[]} conditions
   * @param {{ timeout: number, startUrl?: string }} opts
   */
  waitForConditions(conditions, opts) {
    if (conditions.length === 0) return { success: true };
    const start = Date.now();
    while (Date.now() - start < opts.timeout) {
      const results = conditions.map((c) => ({ condition: c, met: this.checkCondition(c, opts) }));
      if (results.every((r) => r.met)) {
        return { success: true, elapsed: Date.now() - start, conditions: results };
      }
      execSync("sleep 0.2");
    }
    const results = conditions.map((c) => ({ condition: c, met: this.checkCondition(c, opts) }));
    return { success: false, timeout: opts.timeout, conditions: results };
  }

  /**
   * Click element by CSS selector and/or text filter
   * @param {{ selector: string, text?: string, exact?: boolean, nth?: number, timeout?: number }} opts
   */
  jsClick(opts) {
    const _opts = opts;
    const timeout = opts.timeout ?? 5000;
    const start = Date.now();
    // Check if text is a regex pattern (starts and ends with /)
    const isRegex = Boolean(opts.text?.startsWith("/") && opts.text?.endsWith("/"));
    const textPattern = isRegex ? opts.text?.slice(1, -1) : opts.text;

    /**
     * @param {typeof _opts} opts
     * @returns {string}
     */
    function doclick(opts) {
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
        if (els.length === 0)
          return JSON.stringify({ success: false, reason: "No elements found" });
        if (typeof opts.nth === "number") {
          if (opts.nth < 0 || opts.nth >= els.length) {
            return JSON.stringify({
              success: false,
              reason: "Index out of range: " + opts.nth + ". Length: " + els.length + ".",
            });
          }
          els = [els[opts.nth]];
        }
        if (els.length > 1) {
          return JSON.stringify({
            success: false,
            reason:
              "Multiple elements found:\n" +
              els
                .map((e) =>
                  (e.getAttribute("aria-label") || e.textContent || "").substring(0, 40).trim(),
                )
                .join("\n"),
          });
        }
        const el = /** @type {HTMLElement} */ (els[0]);
        /* Check if element is actually visible (not covered by another element) */
        const rect = el.getBoundingClientRect();
        const centerX = rect.x + rect.width / 2;
        const centerY = rect.y + rect.height / 2;
        const topEl = document.elementFromPoint(centerX, centerY);
        if (topEl && !el.contains(topEl) && el !== topEl) {
          const coveringInfo = topEl.outerHTML.split(">")[0].trim() + " />";
          return JSON.stringify({
            success: false,
            reason: "Element is covered by: " + coveringInfo,
          });
        }

        el.click();
        return JSON.stringify({ success: true });
      } catch (err) {
        return JSON.stringify({ success: false, reason: String(err) });
      }
    }

    /** @type {{success: boolean, reason?: string}} */
    let result = { success: false, reason: "Not yet tried" };
    while (Date.now() - start < timeout) {
      const code = `(${doclick.toString()})(${JSON.stringify(opts)})`;
      const jsResult = this.executeJs(code);
      result = JSON.parse(
        jsResult || JSON.stringify({ success: false, reason: "Failed to execute JavaScript" }),
      );
      if (result?.success) return result;
      execSync("sleep 0.25");
    }

    const detail = Object.entries({ ...opts })
      .map((e) => `${e[0]}: ${JSON.stringify(e[1])}`)
      .join(", ");
    throw new Error(`Timed out waiting for element: ${result.reason} (${detail})`);
  }

  goto(/** @type {string} */ url) {
    const escaped = url.replace(/"/g, '\\"');
    const script = `tell application "Google Chrome" to set URL of active tab of front window to "${escaped}"`;
    execSync(`osascript -e '${script}'`);
    return { navigated: url };
  }

  click(/** @type {number} */ x, /** @type {number} */ y) {
    this.focusChrome();
    execSync(`cliclick c:${x},${y}`);
    return { clicked: { x, y } };
  }

  doubleClick(/** @type {number} */ x, /** @type {number} */ y) {
    this.focusChrome();
    execSync("sleep 0.2");
    execSync(`cliclick dc:${x},${y}`);
    return { doubleClicked: { x, y } };
  }

  pressKey(/** @type {string} */ key) {
    this.focusChrome();
    execSync(`cliclick kp:${key}`);
    return { pressed: key };
  }

  typeText(/** @type {string} */ text) {
    this.focusChrome();
    execSync(`cliclick t:${text}`);
    return { typed: text };
  }

  detectText() {
    const result = execSync(`${VISION_SCRIPT} capture`, {
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return JSON.parse(result);
  }

  /** Get accessibility snapshot */
  snapshot() {
    return this.executeFunction(() => {
      /** @type {{role: string, name: string, x: number, y: number}[]} */
      const els = [];
      document
        .querySelectorAll("a,button,input,select,textarea,[role],[aria-label],video")
        .forEach((el) => {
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
          els.push({
            role,
            name: name.replace(/\s+/g, " ").substring(0, 80),
            x: Math.round(rect.x + rect.width / 2),
            y: Math.round(rect.y + rect.height / 2),
          });
        });
      return els;
    });
  }

  printSnapshot(/** @type {string} */ search = "") {
    const elements = this.snapshot();
    const searchLower = search.toLowerCase();
    const filtered = search
      ? elements.filter(
          (/** @type {{name: string, role: string}} */ e) =>
            e.name.toLowerCase().includes(searchLower) ||
            e.role.toLowerCase().includes(searchLower),
        )
      : elements;
    return filtered
      .map(
        (/** @type {{role: string, name: string, x: number, y: number}} */ e) =>
          `${e.role}: "${e.name}" [${e.x},${e.y}]`,
      )
      .join("\n");
  }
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
    const startUrl = remote.getChromeInfo().url;

    // Check preconditions (short timeout, fail fast)
    if (preconditions.length > 0) {
      const precheck = remote.waitForConditions(preconditions, { timeout: 500, startUrl });
      if (!precheck.success) {
        const failed = preconditions.filter((_, i) => !precheck.conditions?.[i]?.met);
        throw new Error(`Precondition not met: ${failed.join(", ")}`);
      }
    }

    // Run the actual procedure with startUrl in context
    const result = await next({ ctx: { ...ctx, startUrl } });

    // Check postconditions if the action succeeded
    if (postconditions.length > 0 && result.ok) {
      const postcheck = remote.waitForConditions(postconditions, { timeout, startUrl });
      if (!postcheck.success) {
        const failed = postconditions.filter((_, i) => !postcheck.conditions?.[i]?.met);
        throw new Error(`Postcondition not met: ${failed.join(", ")}`);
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

  info: t.procedure
    .meta({ description: "Get Chrome window info (URL, title, position)" })
    .query(() => remote.getChromeInfo()),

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
    .mutation(({ input }) => {
      const clickResult = input.double
        ? remote.doubleClick(input.x, input.y)
        : remote.click(input.x, input.y);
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
    .mutation(({ input }) => {
      return remote.jsClick({
        selector: input.selector,
        text: input.text,
        exact: input.exact,
        nth: input.nth,
        timeout: input.wait,
      });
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

  fullscreen: conditionProcedure
    .meta({ description: "Toggle fullscreen mode (press F11)" })
    .mutation(() => remote.pressKey("f11")),

  type: conditionProcedure
    .meta({ description: "Type text (for keyboard shortcuts like 'f' for fullscreen)" })
    .input(
      z.object({
        text: z.string().describe("Text to type"),
      }),
    )
    .mutation(({ input }) => remote.typeText(input.text)),

  // Status
  status: t.procedure
    .meta({ description: "Get current status (playing, fullscreen, URL)" })
    .query(() => ({
      ...remote.getChromeInfo(),
      ...remote.isVideoPlaying(),
      fullscreen: remote.isFullscreen(),
    })),

  "is-playing": t.procedure
    .meta({ description: "Check if video is currently playing" })
    .query(() => remote.isVideoPlaying()),

  "is-fullscreen": t.procedure
    .meta({ description: "Check if browser is in fullscreen mode" })
    .query(() => ({ fullscreen: remote.isFullscreen() })),

  // Accessibility
  snapshot: t.procedure
    .meta({ description: "Show interactive elements on page (accessibility tree)" })
    .input(
      z
        .object({
          filter: z.string().optional().describe("Filter elements by text"),
        })
        .optional(),
    )
    .query(({ input }) => {
      const output = remote.printSnapshot(input?.filter || "");
      console.log(output);
      return { elements: remote.snapshot().length };
    }),

  // OCR (legacy, less reliable)
  detect: t.procedure
    .meta({ description: "Detect text on screen using OCR (less reliable than snapshot)" })
    .query(() => {
      const result = remote.detectText();
      return result.elements?.slice(0, 20) || [];
    }),

  // Calibration
  calibrate: t.procedure
    .meta({ description: "Open calibration page to test click accuracy" })
    .mutation(() => {
      const calibratePath = join(__dirname, "calibrate.html");
      return remote.goto(`file://${calibratePath}`);
    }),
});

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
