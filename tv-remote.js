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

const SimpleConditions = z.enum([
  "playing",        // Video is playing
  "paused",         // Video is paused
  "fullscreen",     // Browser is fullscreen
  "not-fullscreen", // Browser is not fullscreen
  "url-changed",    // URL changed from before action
]);

// For url: and el: prefixed conditions, we use a regex pattern
const PrefixedCondition = z.string().regex(/^(url:|el:)/, "Must start with 'url:' or 'el:'");

const ConditionSchema = z.union([SimpleConditions, PrefixedCondition]);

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
      try { unlinkSync(tmpFile); } catch {}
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
      { encoding: "utf-8" }
    ).trim();
    if (frontmost !== "Google Chrome") {
      throw new Error(`Failed to focus Chrome. Frontmost app is: ${frontmost}`);
    }
  }

  /** Check fullscreen by detecting menu bar presence */
  isFullscreen() {
    try {
      const result = this.detectText();
      const menuBarItems = (result.elements || []).filter((/** @type {{y: number}} */ e) => e.y < 50);
      return menuBarItems.length === 0;
    } catch {
      return false;
    }
  }

  /** Check if video is playing */
  isVideoPlaying() {
    const code = `(function(){var v=document.querySelector('video');if(!v)return{playing:false};return{playing:!v.paused&&!v.ended&&v.readyState>2,paused:v.paused}})()`;
    const result = this.executeJs(code);
    try {
      return JSON.parse(result || "{}");
    } catch {
      return { playing: false, error: true };
    }
  }

  /** Execute JavaScript in Chrome */
  executeJs(/** @type {string} */ code) {
    const escaped = code.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");
    const script = `tell application "Google Chrome"
  tell active tab of front window
    execute javascript "${escaped}"
  end tell
end tell`;
    const tmpFile = join(tmpdir(), `tv-remote-js-${Date.now()}.scpt`);
    try {
      writeFileSync(tmpFile, script, "utf-8");
      const result = execSync(`osascript "${tmpFile}"`, { encoding: "utf-8", timeout: 10000 });
      unlinkSync(tmpFile);
      return result.trim();
    } catch {
      try { unlinkSync(tmpFile); } catch {}
      return null;
    }
  }

  /** Check if element exists */
  elementExists(/** @type {string} */ selector) {
    const escaped = selector.replace(/'/g, "\\'");
    const code = `(function(){return document.querySelector('${escaped}')!==null})()`;
    return this.executeJs(code) === "true";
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
      const results = conditions.map(c => ({ condition: c, met: this.checkCondition(c, opts) }));
      if (results.every(r => r.met)) {
        return { success: true, elapsed: Date.now() - start, conditions: results };
      }
      execSync("sleep 0.2");
    }
    const results = conditions.map(c => ({ condition: c, met: this.checkCondition(c, opts) }));
    return { success: false, timeout: opts.timeout, conditions: results };
  }

  /**
   * Click element by CSS selector and/or text filter
   * @param {{ selector: string, text?: string, exact?: boolean, nth?: number, timeout?: number }} opts
   */
  jsClick(opts) {
    const timeout = opts.timeout ?? 5000;
    const start = Date.now();
    // Check if text is a regex pattern (starts and ends with /)
    const isRegex = Boolean(opts.text?.startsWith('/') && opts.text?.endsWith('/'));
    const textPattern = isRegex ? opts.text?.slice(1, -1) : opts.text;
    
    while (Date.now() - start < timeout) {
      const code = dedent`
        (function(){
          var selector = ${JSON.stringify(opts.selector)};
          var searchText = ${JSON.stringify(textPattern)};
          var isRegex = ${JSON.stringify(isRegex)};
          var exact = ${JSON.stringify(opts.exact || false)};
          var nth = ${JSON.stringify(opts.nth)};
          var els = Array.from(document.querySelectorAll(selector)).filter(function(e) {
            return e.offsetParent !== null;
          });
          if (searchText) {
            els = els.filter(function(e) {
              var text = (e.getAttribute('aria-label') || e.textContent || '').trim();
              if (isRegex) {
                return new RegExp(searchText, 'i').test(text);
              }
              var lower = searchText.toLowerCase();
              var textLower = text.toLowerCase();
              return exact ? textLower === lower : textLower.includes(lower);
            });
          }
          if (els.length === 0) return JSON.stringify({ clicked: false, waiting: true, error: 'No elements found' });
          if (nth != null) {
            if (nth < 0 || nth >= els.length) return JSON.stringify({ clicked: false, waiting: true, error: 'Index out of range', count: els.length });
            els = [els[nth]];
          }
          if (els.length > 1) return JSON.stringify({
            clicked: false,
            error: 'Multiple elements found',
            count: els.length,
            matches: els.slice(0, 5).map(function(e) {
              return (e.getAttribute('aria-label') || e.textContent || '').substring(0, 40).trim();
            })
          });
          var el = els[0];
          el.click();
          return JSON.stringify({ clicked: true, text: (el.getAttribute('aria-label') || el.textContent || '').substring(0, 50).trim() });
        })()
      `;
      
      const raw = this.executeJs(code);
      try {
        const result = JSON.parse(raw || "{}");
        if (result.waiting) {
          execSync("sleep 0.25");
          continue;
        }
        result.elapsed = Date.now() - start;
        return result;
      } catch {
        return { clicked: false, error: raw };
      }
    }
    
    return { clicked: false, error: `Timeout waiting for element`, timeout, selector: opts.selector, text: opts.text };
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

  detectText() {
    const result = execSync(`${VISION_SCRIPT} capture`, {
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return JSON.parse(result);
  }

  /** Get accessibility snapshot */
  snapshot() {
    const code = `(function(){var els=[];document.querySelectorAll('a,button,input,select,textarea,[role],[aria-label],video').forEach(function(el){if(el.offsetParent===null&&el.tagName!=='INPUT')return;var rect=el.getBoundingClientRect();if(rect.width===0&&rect.height===0)return;var role=el.getAttribute('role')||{A:'link',BUTTON:'button',INPUT:'textbox',SELECT:'combobox',VIDEO:'video'}[el.tagName]||'generic';var name=el.getAttribute('aria-label')||el.getAttribute('alt')||el.getAttribute('title')||(el.textContent||'').trim().substring(0,60);if(!name)return;els.push({role:role,name:name.replace(/\\s+/g,' ').substring(0,80),x:Math.round(rect.x+rect.width/2),y:Math.round(rect.y+rect.height/2)})});return JSON.stringify(els)})()`;
    const result = this.executeJs(code);
    try {
      return JSON.parse(result || "[]");
    } catch {
      return [];
    }
  }

  printSnapshot(/** @type {string} */ search = "") {
    const elements = this.snapshot();
    const searchLower = search.toLowerCase();
    const filtered = search
      ? elements.filter((/** @type {{name: string, role: string}} */ e) =>
          e.name.toLowerCase().includes(searchLower) || e.role.toLowerCase().includes(searchLower))
      : elements;
    return filtered.map((/** @type {{role: string, name: string, x: number, y: number}} */ e) =>
      `${e.role}: "${e.name}" [${e.x},${e.y}]`
    ).join("\n");
  }
}

// ============================================================================
// tRPC Router
// ============================================================================

/** @typedef {import('trpc-cli').TrpcCliMeta} TrpcCliMeta */
const t = initTRPC.meta().create();
const remote = new TVRemote();

// Shared input schema for condition options
const ConditionInput = {
  precondition: z.array(ConditionSchema).optional().describe("Conditions that must be true before action (fails fast)"),
  postcondition: z.array(ConditionSchema).optional().describe("Conditions to wait for after action"),
  timeout: z.number().optional().default(5000).describe("Timeout for postconditions in ms"),
};

/**
 * Middleware that handles precondition/postcondition checking
 * Stores startUrl in context, checks preconditions before, postconditions after
 */
const withConditions = t.middleware(async ({ input, next, ctx }) => {
  const opts = /** @type {{ precondition?: string[], postcondition?: string[], timeout?: number } | undefined} */ (input) || {};
  const preconditions = opts.precondition || [];
  const postconditions = opts.postcondition || [];
  const timeout = opts.timeout || 5000;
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
    // Merge postcondition results with the procedure result
    return {
      ...result,
      data: { .../** @type {{}} */ (result.data), ...postcheck },
    };
  }
  
  return result;
});

// Procedure with condition support
const conditionProcedure = t.procedure.use(withConditions);

const router = t.router({
  // Navigation
  goto: conditionProcedure
    .meta({ description: "Navigate to URL" })
    .input(z.object({ 
      url: z.string().describe("URL to navigate to"),
      ...ConditionInput,
    }))
    .mutation(({ input }) => remote.goto(input.url)),

  info: t.procedure
    .meta({ description: "Get Chrome window info (URL, title, position)" })
    .query(() => remote.getChromeInfo()),

  // Clicking - coordinates
  clickCoordinates: conditionProcedure
    .meta({ description: "Click at screen coordinates" })
    .input(z.object({
      x: z.number().describe("X coordinate"),
      y: z.number().describe("Y coordinate"),
      double: z.boolean().optional().describe("Double-click instead of single click"),
      ...ConditionInput,
    }))
    .mutation(({ input }) => {
      const clickResult = input.double
        ? remote.doubleClick(input.x, input.y)
        : remote.click(input.x, input.y);
      return { ...clickResult, success: true };
    }),

  // Clicking - by text/selector
  click: conditionProcedure
    .meta({ description: "Click element by CSS selector and/or text filter" })
    .input(z.object({
      selector: z.string().default("a,button,[role=button]").describe("CSS selector"),
      text: z.string().optional().describe("Filter by text content or aria-label"),
      exact: z.boolean().default(false).describe("Require exact text match"),
      nth: z.number().optional().describe("Click nth match (0-indexed) when multiple found"),
      wait: z.number().default(5000).describe("Max time (ms) to wait for element"),
      ...ConditionInput,
    }).refine(data => data.selector || data.text, {
      message: "At least one of --selector or --text is required",
    }))
    .mutation(({ input }) => {
      const clickResult = remote.jsClick({ selector: input.selector, text: input.text, exact: input.exact, nth: input.nth, timeout: input.wait });
      if (!clickResult.clicked) {
        const details = [
          clickResult.selector && `selector=${JSON.stringify(clickResult.selector)}`,
          clickResult.text && `text=${JSON.stringify(clickResult.text)}`,
          clickResult.matches && `matches: ${clickResult.matches.join(', ')}`,
        ].filter(Boolean).join(', ');
        throw new Error(`${clickResult.error}${details ? ` (${details})` : ''}`);
      }
      return { ...clickResult, success: true };
    }),

  // Keyboard
  key: conditionProcedure
    .meta({ description: "Press a key (space, return, esc, f11, arrow-up, arrow-down, etc.)" })
    .input(z.object({ 
      key: z.string().describe("Key name"),
      ...ConditionInput,
    }))
    .mutation(({ input }) => remote.pressKey(input.key)),

  fullscreen: conditionProcedure
    .meta({ description: "Toggle fullscreen mode (press F11)" })
    .input(z.object({ ...ConditionInput }).optional())
    .mutation(() => remote.pressKey("f11")),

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
    .input(z.object({
      filter: z.string().optional().describe("Filter elements by text"),
    }).optional())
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
