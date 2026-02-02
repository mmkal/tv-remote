#!/usr/bin/env node
/**
 * TV Remote - Screen-based browser automation with Apple Vision
 * Fast, local text detection using native macOS Vision framework
 */

import { execSync } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VISION_SCRIPT = join(__dirname, "vision-detect.swift");
const OUTPUT_DIR = join(__dirname, "output");

class TVRemote {
  /**
   * Detect if Chrome is on extended display and get offset
   */
  getDisplayOffset(chromeInfo) {
    // Main display width - approximate for Retina displays
    const mainDisplayWidth = 1728;

    if (chromeInfo.x >= mainDisplayWidth) {
      return { x: mainDisplayWidth, y: 0, display: 2 };
    }
    return { x: 0, y: 0, display: 1 };
  }

  /**
   * Get Chrome window info
   */
  getChromeInfo() {
    const systemEventsScript = `
      tell application "Google Chrome"
        set currentURL to URL of active tab of front window
        set pageTitle to title of active tab of front window
      end tell
      tell application "System Events"
        tell process "Google Chrome"
          set win to window 1
          set winPos to position of win
          set winSize to size of win
          return "{\\"url\\": \\"" & currentURL & "\\", \\"title\\": \\"" & pageTitle & "\\", \\"x\\": " & (item 1 of winPos) & ", \\"y\\": " & (item 2 of winPos) & ", \\"w\\": " & (item 1 of winSize) & ", \\"h\\": " & (item 2 of winSize) & "}"
        end tell
      end tell
    `;

    try {
      const result = execSync(`osascript -e '${systemEventsScript}'`, {
        encoding: "utf-8",
        timeout: 5000,
      });
      return JSON.parse(result.trim());
    } catch (err) {
      return this.getChromeInfoFallback();
    }
  }

  getChromeInfoFallback() {
    const fallbackScript = `tell application "Google Chrome"
  set currentURL to URL of active tab of front window
  set pageTitle to title of active tab of front window
  set winBounds to bounds of front window
  set winX to item 1 of winBounds
  set winY to item 2 of winBounds
  set winW to (item 3 of winBounds) - winX
  set winH to (item 4 of winBounds) - winY
  return "{\"url\": \"" & currentURL & "\", \"title\": \"" & pageTitle & "\", \"x\": " & winX & ", \"y\": " & winY & ", \"w\": " & winW & ", \"h\": " & winH & "}"
end tell`;

    const tmpFile = join(tmpdir(), `tv-remote-chrome-${Date.now()}.scpt`);

    try {
      writeFileSync(tmpFile, fallbackScript, "utf-8");
      const result = execSync(`osascript "${tmpFile}"`, {
        encoding: "utf-8",
        timeout: 5000,
      });
      unlinkSync(tmpFile);
      return JSON.parse(result.trim());
    } catch (err) {
      try {
        unlinkSync(tmpFile);
      } catch {}
      throw new Error(`Chrome not accessible: ${err.message}`);
    }
  }

  focusChrome() {
    execSync("osascript -e 'tell application \"Google Chrome\" to activate'");
  }

  /**
   * Check if we're in fullscreen mode by detecting menu bar presence
   * If no menu bar items are visible (y < 50), we're in fullscreen
   */
  isFullscreen() {
    try {
      const result = this.detectText();
      const menuBarItems = (result.elements || []).filter(e => e.y < 50);
      return menuBarItems.length === 0;
    } catch {
      return false;
    }
  }

  /**
   * Check if video is playing on the page
   * Checks actual video.paused state, not just element presence
   */
  isVideoPlaying() {
    const script = `
      tell application "Google Chrome"
        tell active tab of front window
          execute javascript "
            (function() {
              // Find video element
              const video = document.querySelector('video');
              if (!video) return JSON.stringify({playing: false, service: null});
              
              const isPlaying = !video.paused && !video.ended && video.readyState > 2;
              
              // Detect service
              let service = 'html5-video';
              if (document.querySelector('smp-toucan-player')) service = 'bbc-iplayer';
              else if (document.querySelector('.watch-video, .NFPlayer') || location.hostname.includes('netflix')) service = 'netflix';
              else if (location.hostname.includes('itv.com')) service = 'itv';
              else if (location.hostname.includes('channel4')) service = 'channel4';
              
              return JSON.stringify({playing: isPlaying, service: service, paused: video.paused, readyState: video.readyState});
            })();
          "
        end tell
      end tell
    `;
    try {
      const result = execSync(`osascript -e '${script.replace(/'/g, "'\"'\"'")}'`, {
        encoding: "utf-8",
        timeout: 10000,
      });
      return JSON.parse(result.trim());
    } catch {
      return { playing: false, service: null, error: true };
    }
  }

  /**
   * Execute JavaScript in Chrome and return result
   */
  executeJs(code) {
    const escaped = code.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
    const script = `
      tell application "Google Chrome"
        tell active tab of front window
          execute javascript "${escaped}"
        end tell
      end tell
    `;
    try {
      const result = execSync(`osascript -e '${script.replace(/'/g, "'\"'\"'")}'`, {
        encoding: "utf-8",
        timeout: 10000,
      });
      return result.trim();
    } catch (e) {
      return null;
    }
  }

  /**
   * Click element by CSS selector or aria-label using JavaScript
   * More reliable than coordinate clicking
   */
  /**
   * Click element using JavaScript
   * @param {string} selector - Text to search for, or CSS selector if cssSelector=true
   * @param {object} options
   * @param {boolean} options.cssSelector - Treat selector as CSS selector
   * @param {boolean} options.allowMultiple - Don't error if multiple matches (clicks first)
   */
  jsClick(selector, options = {}) {
    const cssMode = options.cssSelector;
    const allowMultiple = options.allowMultiple;
    
    const code = cssMode ? `
      (function() {
        const els = Array.from(document.querySelectorAll('${selector}')).filter(el => el.offsetParent !== null);
        if (els.length === 0) return JSON.stringify({clicked: false, error: 'No elements found'});
        if (els.length > 1 && !${allowMultiple}) {
          return JSON.stringify({
            clicked: false, 
            error: 'Multiple elements found - disambiguate with more specific selector',
            count: els.length,
            matches: els.slice(0, 5).map(e => (e.getAttribute('aria-label') || e.textContent || '').substring(0, 40).trim())
          });
        }
        els[0].click();
        return JSON.stringify({clicked: true, text: (els[0].getAttribute('aria-label') || els[0].textContent || '').substring(0, 50).trim()});
      })();
    ` : `
      (function() {
        const searchText = '${selector}'.toLowerCase();
        
        // Try CSS selector first
        let el = document.querySelector('${selector}');
        if (el && el.offsetParent !== null) {
          el.click();
          return JSON.stringify({clicked: true, text: (el.getAttribute('aria-label') || el.textContent || '').substring(0, 50).trim(), method: 'css'});
        }
        
        // Try aria-label contains
        el = document.querySelector('[aria-label*="${selector}"]');
        if (el && el.offsetParent !== null) {
          el.click();
          return JSON.stringify({clicked: true, text: (el.getAttribute('aria-label') || el.textContent || '').substring(0, 50).trim(), method: 'aria'});
        }
        
        // Search by text content
        const els = Array.from(document.querySelectorAll('a, button, [role=button]'))
          .filter(e => e.offsetParent !== null)
          .filter(e => {
            const aria = (e.getAttribute('aria-label') || '').toLowerCase();
            const text = (e.textContent || '').toLowerCase();
            return aria.includes(searchText) || text.includes(searchText);
          });
        
        if (els.length === 0) return JSON.stringify({clicked: false, error: 'No elements found'});
        if (els.length > 1 && !${allowMultiple}) {
          return JSON.stringify({
            clicked: false,
            error: 'Multiple elements found - disambiguate with more specific text or use --selector with CSS',
            count: els.length,
            matches: els.slice(0, 5).map(e => (e.getAttribute('aria-label') || e.textContent || '').substring(0, 40).trim())
          });
        }
        els[0].click();
        return JSON.stringify({clicked: true, text: (els[0].getAttribute('aria-label') || els[0].textContent || '').substring(0, 50).trim(), method: 'text'});
      })();
    `;
    
    const result = this.executeJs(code);
    try {
      return JSON.parse(result);
    } catch {
      return { clicked: false, error: result };
    }
  }

  /**
   * JS click with wait for condition (like clickAndWait but using JS click)
   */
  jsClickAndWait(selector, options = {}) {
    const timeout = options.timeout || 5000;
    const startTime = Date.now();
    const startUrl = this.getChromeInfo().url;

    // Perform the JS click (pass through cssSelector and allowMultiple options)
    const clickResult = this.jsClick(selector, {
      cssSelector: options.cssSelector,
      allowMultiple: options.allowMultiple,
    });
    if (!clickResult.clicked) {
      return { success: false, error: clickResult.error || "Element not found", selector, ...clickResult };
    }

    // Check condition in a loop
    const checkCondition = () => {
      if (options.urlContains) {
        const currentUrl = this.getChromeInfo().url;
        return currentUrl.includes(options.urlContains);
      }
      if (options.urlChanges) {
        const currentUrl = this.getChromeInfo().url;
        return currentUrl !== startUrl;
      }
      if (options.playing) {
        return this.isVideoPlaying().playing;
      }
      if (options.fullscreen !== undefined) {
        return this.isFullscreen() === options.fullscreen;
      }
      return true; // No condition specified
    };

    // Poll until condition met or timeout
    while (Date.now() - startTime < timeout) {
      if (checkCondition()) {
        const elapsed = Date.now() - startTime;
        const result = {
          success: true,
          clicked: clickResult.text,
          elapsed: `${elapsed}ms`
        };
        if (options.urlContains || options.urlChanges) {
          result.url = this.getChromeInfo().url;
        }
        if (options.playing) {
          result.playing = this.isVideoPlaying();
        }
        if (options.fullscreen !== undefined) {
          result.fullscreen = this.isFullscreen();
        }
        return result;
      }
      execSync("sleep 0.2");
    }

    // Timeout reached
    const result = {
      success: false,
      clicked: clickResult.text,
      timeout: `${timeout}ms`
    };
    if (options.urlContains) {
      result.expected = `URL contains "${options.urlContains}"`;
      result.actual = this.getChromeInfo().url;
    }
    if (options.urlChanges) {
      result.expected = "URL to change";
      result.actual = this.getChromeInfo().url;
    }
    if (options.playing) {
      result.expected = "video playing";
      result.actual = this.isVideoPlaying();
    }
    if (options.fullscreen !== undefined) {
      result.expected = `fullscreen=${options.fullscreen}`;
      result.actual = `fullscreen=${this.isFullscreen()}`;
    }
    return result;
  }

  goto(url) {
    const script = `
      tell application "Google Chrome"
        set URL of active tab of front window to "${url}"
      end tell
    `;
    execSync(`osascript -e '${script}'`);
    console.log(JSON.stringify({ navigated: url }));
  }

  click(x, y) {
    this.focusChrome();
    execSync(`cliclick c:${x},${y}`);
    console.log(JSON.stringify({ clicked: `${x},${y}` }));
  }

  doubleClick(x, y) {
    this.focusChrome();
    // Small delay to ensure Chrome is focused before double-clicking
    execSync("sleep 0.2");
    execSync(`cliclick dc:${x},${y}`);
    console.log(JSON.stringify({ doubleClicked: `${x},${y}` }));
  }

  /**
   * Click and wait for a condition to be met
   * @param {number} x - X coordinate
   * @param {number} y - Y coordinate
   * @param {object} options - Condition options
   * @param {string} options.urlContains - Wait for URL to contain this string
   * @param {string} options.urlChanges - Wait for URL to change from current
   * @param {boolean} options.fullscreen - Wait for fullscreen state to match
   * @param {number} options.timeout - Timeout in ms (default 5000)
   * @param {boolean} options.dblclick - Use double-click instead of click
   */
  clickAndWait(x, y, options = {}) {
    const timeout = options.timeout || 5000;
    const startTime = Date.now();
    const startUrl = this.getChromeInfo().url;
    const startFullscreen = this.isFullscreen();

    // Perform the click
    if (options.dblclick) {
      this.focusChrome();
      execSync("sleep 0.2");
      execSync(`cliclick dc:${x},${y}`);
    } else {
      this.focusChrome();
      execSync(`cliclick c:${x},${y}`);
    }

    // Check condition in a loop
    const checkCondition = () => {
      if (options.urlContains) {
        const currentUrl = this.getChromeInfo().url;
        return currentUrl.includes(options.urlContains);
      }
      if (options.urlChanges) {
        const currentUrl = this.getChromeInfo().url;
        return currentUrl !== startUrl;
      }
      if (options.fullscreen !== undefined) {
        return this.isFullscreen() === options.fullscreen;
      }
      return true; // No condition specified
    };

    // Poll until condition met or timeout
    while (Date.now() - startTime < timeout) {
      if (checkCondition()) {
        const elapsed = Date.now() - startTime;
        const result = {
          success: true,
          clicked: `${x},${y}`,
          elapsed: `${elapsed}ms`
        };
        if (options.urlContains || options.urlChanges) {
          result.url = this.getChromeInfo().url;
        }
        if (options.fullscreen !== undefined) {
          result.fullscreen = this.isFullscreen();
        }
        return result;
      }
      execSync("sleep 0.2");
    }

    // Timeout reached
    const result = {
      success: false,
      clicked: `${x},${y}`,
      timeout: `${timeout}ms`
    };
    if (options.urlContains) {
      result.expected = `URL contains "${options.urlContains}"`;
      result.actual = this.getChromeInfo().url;
    }
    if (options.urlChanges) {
      result.expected = "URL to change";
      result.actual = this.getChromeInfo().url;
    }
    if (options.fullscreen !== undefined) {
      result.expected = `fullscreen=${options.fullscreen}`;
      result.actual = `fullscreen=${this.isFullscreen()}`;
    }
    return result;
  }

  type(text) {
    this.focusChrome();
    execSync(`cliclick t:"${text}"`);
    console.log(JSON.stringify({ typed: text }));
  }

  pressKey(key) {
    this.focusChrome();
    execSync(`cliclick kp:${key}`);
    console.log(JSON.stringify({ pressed: key }));
  }

  detectText() {
    const result = execSync(`${VISION_SCRIPT} capture`, {
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return JSON.parse(result);
  }

  findText(searchText) {
    const result = execSync(`${VISION_SCRIPT} find "${searchText}"`, {
      encoding: "utf-8",
    });
    return JSON.parse(result);
  }

  /**
   * Query DOM for clickable elements with ARIA labels
   * Useful for finding buttons that vision can't detect (icons, play buttons)
   */
  queryAria(search = "") {
    const script = `
      tell application "Google Chrome"
        tell active tab of front window
          execute javascript "
            JSON.stringify(
              Array.from(document.querySelectorAll('a, button, [role=button], [aria-label]'))
                .filter(el => el.offsetParent !== null)
                .filter(el => {
                  const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                  const text = (el.textContent || '').toLowerCase();
                  const search = '${search}'.toLowerCase();
                  return !search || aria.includes(search) || text.includes(search);
                })
                .slice(0, 30)
                .map(el => {
                  const rect = el.getBoundingClientRect();
                  return {
                    aria: el.getAttribute('aria-label') || '',
                    text: (el.textContent || '').trim().substring(0, 50),
                    x: Math.round(rect.x + rect.width/2),
                    y: Math.round(rect.y + rect.height/2)
                  };
                })
            );
          "
        end tell
      end tell
    `;
    const result = execSync(`osascript -e '${script.replace(/'/g, "'\"'\"'")}'`, {
      encoding: "utf-8",
      timeout: 10000,
    });
    return JSON.parse(result.trim() || "[]");
  }

  /**
   * Click element by ARIA label search
   */
  clickAria(search) {
    const elements = this.queryAria(search);
    if (elements.length === 0) {
      console.error(`No element found matching: "${search}"`);
      return null;
    }
    const el = elements[0];
    console.log(`Found "${el.aria || el.text}" at ${el.x},${el.y}`);
    this.click(el.x, el.y);
    return el;
  }

  /**
   * Get accessibility snapshot of the page (like Playwright's accessibility snapshot)
   * Returns a tree of interactive elements with their roles, names, and positions
   */
  snapshot() {
    const script = `
      tell application "Google Chrome"
        tell active tab of front window
          execute javascript "
            (function() {
              const interactiveRoles = new Set(['button', 'link', 'menuitem', 'option', 'tab', 'textbox', 'checkbox', 'radio', 'slider', 'spinbutton', 'combobox', 'searchbox', 'switch', 'menuitemcheckbox', 'menuitemradio', 'treeitem']);
              const interactiveTags = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'VIDEO', 'AUDIO']);
              
              function getAccessibleName(el) {
                return el.getAttribute('aria-label') 
                  || el.getAttribute('alt')
                  || el.getAttribute('title')
                  || el.getAttribute('placeholder')
                  || (el.tagName === 'INPUT' && el.value)
                  || (el.textContent || '').trim().substring(0, 60);
              }
              
              function getRole(el) {
                const explicit = el.getAttribute('role');
                if (explicit) return explicit;
                const tag = el.tagName;
                if (tag === 'A' && el.href) return 'link';
                if (tag === 'BUTTON') return 'button';
                if (tag === 'INPUT') {
                  const type = el.type || 'text';
                  if (type === 'checkbox') return 'checkbox';
                  if (type === 'radio') return 'radio';
                  if (type === 'submit' || type === 'button') return 'button';
                  return 'textbox';
                }
                if (tag === 'SELECT') return 'combobox';
                if (tag === 'TEXTAREA') return 'textbox';
                if (tag === 'VIDEO') return 'video';
                if (tag === 'IMG') return 'img';
                return null;
              }
              
              const elements = [];
              const seen = new Set();
              
              document.querySelectorAll('a, button, input, select, textarea, [role], [aria-label], video, audio, img[alt]').forEach(el => {
                if (el.offsetParent === null && el.tagName !== 'INPUT') return;
                if (seen.has(el)) return;
                seen.add(el);
                
                const role = getRole(el);
                const name = getAccessibleName(el);
                if (!role && !name) return;
                
                const rect = el.getBoundingClientRect();
                if (rect.width === 0 && rect.height === 0) return;
                
                elements.push({
                  role: role || 'generic',
                  name: name.replace(/\\\\s+/g, ' ').substring(0, 80),
                  x: Math.round(rect.x + rect.width/2),
                  y: Math.round(rect.y + rect.height/2),
                  tag: el.tagName.toLowerCase()
                });
              });
              
              return JSON.stringify(elements);
            })();
          "
        end tell
      end tell
    `;
    const result = execSync(`osascript -e '${script.replace(/'/g, "'\"'\"'")}'`, {
      encoding: "utf-8",
      timeout: 10000,
    });
    return JSON.parse(result.trim() || "[]");
  }

  /**
   * Print a concise accessibility snapshot (similar to Playwright)
   */
  printSnapshot(search = "") {
    const elements = this.snapshot();
    const searchLower = search.toLowerCase();
    const filtered = search 
      ? elements.filter(e => 
          e.name.toLowerCase().includes(searchLower) || 
          e.role.toLowerCase().includes(searchLower))
      : elements;
    
    const lines = filtered.map(e => {
      const pos = `[${e.x},${e.y}]`;
      return `${e.role}: "${e.name}" ${pos}`;
    });
    return lines.join('\n');
  }

  async findAndClick(description) {
    console.log(`Looking for: "${description}"...`);

    const chromeInfo = this.getChromeInfo();
    const offset = this.getDisplayOffset(chromeInfo);

    const chromeBounds = {
      minX: chromeInfo.x - offset.x,
      maxX: chromeInfo.x - offset.x + chromeInfo.w,
      minY: chromeInfo.y - offset.y,
      maxY: chromeInfo.y - offset.y + chromeInfo.h,
    };

    console.log(
      `Chrome window: ${chromeBounds.minX},${chromeBounds.minY} to ${chromeBounds.maxX},${chromeBounds.maxY}`,
    );

    const allText = this.detectText();

    const searchLower = description.toLowerCase();
    const matches = (allText.elements || []).filter((el) => {
      const inWindow =
        el.x >= chromeBounds.minX &&
        el.x <= chromeBounds.maxX &&
        el.y >= chromeBounds.minY &&
        el.y <= chromeBounds.maxY;
      const textMatch = el.text?.toLowerCase().includes(searchLower);
      return inWindow && textMatch;
    });

    if (matches.length === 0) {
      console.error(`Could not find: "${description}"`);
      const texts = (allText.elements || [])
        .filter((el) => el.x >= chromeBounds.minX && el.x <= chromeBounds.maxX)
        .map((e) => e.text)
        .slice(0, 10);
      console.error("Available:", texts.join(", "));
      return null;
    }

    const match = matches[0];
    const clickX = match.x + offset.x;
    const clickY = match.y + offset.y;
    console.log(`Found "${match.text}" at ${clickX},${clickY}`);
    this.click(clickX, clickY);

    return { x: clickX, y: clickY, text: match.text };
  }

  showHelp() {
    console.log(`
TV Remote - Hands-free browser automation

Usage: tv-remote <command> [args]

Navigation:
  goto <url>              Navigate to URL
  find <text>             Find text via OCR and click (less reliable)
  detect                  Show all OCR-detected text

Accessibility (PREFERRED):
  snapshot [text]         Show interactive elements (filter by text)
  aria <text>             Query ARIA labels (JSON output)
  click-aria <text>       Find by ARIA label and click

JavaScript Click (MORE RELIABLE):
  js-click <text>         Click element by text/aria-label
  js-click <css> --selector   Click by CSS selector
    Options:
      --selector          Treat argument as CSS selector
      --allow-multiple    Don't error on multiple matches (clicks first)
      --url-contains=X    Wait for URL to contain X
      --url-changes       Wait for URL to change
      --playing           Wait for video to start playing
      --fullscreen        Wait for fullscreen mode
      --timeout=5000      Set timeout in ms

Control:
  click <x> <y>           Click at coordinates
  dblclick <x> <y>        Double-click (for fullscreen on video)
  click-wait <x> <y> [opts]  Click and wait for condition
  key <name>              Press key (space, esc, arrow-down, return)
  fullscreen              Toggle fullscreen (F11)

Status:
  info                    Get Chrome window info
  is-playing              Check if video is playing
  is-fullscreen           Check if in fullscreen mode

Examples:
  tv-remote goto "https://www.netflix.com/search?q=runaway"
  tv-remote snapshot "play"
  tv-remote js-click "Play Movie"
  tv-remote js-click ".text-button.play" --selector
  tv-remote js-click "Play" --playing --timeout=10000
  tv-remote dblclick 584 550
`);
  }
}

async function main() {
  const remote = new TVRemote();
  const args = process.argv.slice(2);
  const command = args[0];
  const rest = args.slice(1);

  switch (command) {
    case "info": {
      console.log(JSON.stringify(remote.getChromeInfo()));
      break;
    }
    case "goto": {
      remote.goto(rest[0]);
      break;
    }
    case "click": {
      remote.click(parseInt(rest[0]), parseInt(rest[1]));
      break;
    }
    case "dblclick": {
      remote.doubleClick(parseInt(rest[0]), parseInt(rest[1]));
      break;
    }
    case "click-wait": {
      // Usage: click-wait <x> <y> [--url-contains=X] [--url-changes] [--fullscreen] [--no-fullscreen] [--dblclick] [--timeout=5000]
      const x = parseInt(rest[0]);
      const y = parseInt(rest[1]);
      const options = {};
      for (const arg of rest.slice(2)) {
        if (arg.startsWith("--url-contains=")) {
          options.urlContains = arg.split("=")[1];
        } else if (arg === "--url-changes") {
          options.urlChanges = true;
        } else if (arg === "--fullscreen") {
          options.fullscreen = true;
        } else if (arg === "--no-fullscreen") {
          options.fullscreen = false;
        } else if (arg === "--dblclick") {
          options.dblclick = true;
        } else if (arg.startsWith("--timeout=")) {
          options.timeout = parseInt(arg.split("=")[1]);
        }
      }
      const result = remote.clickAndWait(x, y, options);
      console.log(JSON.stringify(result, null, 2));
      if (!result.success) process.exit(1);
      break;
    }
    case "key": {
      remote.pressKey(rest[0]);
      break;
    }
    case "fullscreen": {
      remote.pressKey("f11");
      break;
    }
    case "find": {
      await remote.findAndClick(rest.join(" "));
      break;
    }
    case "detect": {
      const result = remote.detectText();
      console.log(JSON.stringify(result.elements?.slice(0, 20) || [], null, 2));
      break;
    }
    case "calibrate": {
      const calibratePath = join(__dirname, "calibrate.html");
      remote.goto(`file://${calibratePath}`);
      break;
    }
    case "aria": {
      const elements = remote.queryAria(rest.join(" "));
      console.log(JSON.stringify(elements, null, 2));
      break;
    }
    case "click-aria": {
      remote.clickAria(rest.join(" "));
      break;
    }
    case "snapshot": {
      console.log(remote.printSnapshot(rest.join(" ")));
      break;
    }
    case "is-fullscreen": {
      const fullscreen = remote.isFullscreen();
      console.log(JSON.stringify({ fullscreen }));
      break;
    }
    case "is-playing": {
      const result = remote.isVideoPlaying();
      console.log(JSON.stringify(result));
      break;
    }
    case "js-click": {
      // Usage: js-click <selector> [--selector] [--allow-multiple] [--url-contains=X] [--url-changes] [--playing] [--fullscreen] [--timeout=5000]
      const selectorParts = [];
      const options = {};
      for (const arg of rest) {
        if (arg.startsWith("--url-contains=")) {
          options.urlContains = arg.split("=")[1];
        } else if (arg === "--url-changes") {
          options.urlChanges = true;
        } else if (arg === "--playing") {
          options.playing = true;
        } else if (arg === "--fullscreen") {
          options.fullscreen = true;
        } else if (arg === "--no-fullscreen") {
          options.fullscreen = false;
        } else if (arg.startsWith("--timeout=")) {
          options.timeout = parseInt(arg.split("=")[1]);
        } else if (arg === "--selector") {
          options.cssSelector = true;
        } else if (arg === "--allow-multiple") {
          options.allowMultiple = true;
        } else {
          selectorParts.push(arg);
        }
      }
      const selector = selectorParts.join(" ");
      
      // If any wait options specified, use jsClickAndWait
      if (options.urlContains || options.urlChanges || options.playing || options.fullscreen !== undefined) {
        const result = remote.jsClickAndWait(selector, options);
        console.log(JSON.stringify(result, null, 2));
        if (!result.success) process.exit(1);
      } else {
        const result = remote.jsClick(selector, options);
        console.log(JSON.stringify(result));
        if (!result.clicked) process.exit(1);
      }
      break;
    }
    default:
      remote.showHelp();
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
