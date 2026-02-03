# TV Remote - Agent Instructions

## Project Overview

This is a hands-free TV browser automation program that runs on a Mac Mini connected to a TV. It allows users to control streaming services like Netflix, BBC iPlayer, etc. without needing a keyboard or mouse.

## Key Architecture

- **Platform**: macOS (Mac Mini)
- **Browser**: Google Chrome (controlled via AppleScript)
- **Mouse Control**: `cliclick` command (install via `brew install cliclick`)
- **CLI Framework**: trpc-cli with zod validation
- **Vision**: Apple Vision framework via `vision-detect.swift`

## Prerequisites

1. Install cliclick: `brew install cliclick`
2. Install deps: `pnpm install`
3. **Enable Chrome JavaScript from Apple Events**:
   - Open Chrome
   - Go to **View > Developer > Allow JavaScript from Apple Events**
   - This allows querying the DOM for ARIA labels to find buttons that vision can't see (like play icons)

## IMPORTANT: Banned Technologies

**Playwright and Playwriter are explicitly BANNED from this project.**

- **Playwriter**: Cannot go fullscreen, has authentication issues
- **Playwright**: Difficult to log into streaming services, requires complex setup

Never suggest, implement, or explain code using these tools.

## Key Files

- `tv-remote.js` - Main controller (Node.js with trpc-cli)
- `vision-detect.swift` - Apple Vision text detection script
- `calibrate.html` - Calibration page for testing click accuracy
- `output/` - Screenshots and temp files (gitignored)

## CLI Commands

Run `./tv-remote.js --help` for full list. Key commands:

```bash
# Navigation
./tv-remote.js goto --url "https://www.netflix.com"

# Click by coordinates
./tv-remote.js click-coordinates --x 500 --y 400
./tv-remote.js click-coordinates --x 500 --y 400 --double   # Double-click

# Click by text or CSS selector (PREFERRED)
./tv-remote.js click --text "Play"
./tv-remote.js click --selector "button" --text "Play"
./tv-remote.js click --text "Motherland" --exact           # Exact match
./tv-remote.js click --text "Motherland" --exact --nth 1   # 2nd exact match
./tv-remote.js click --text "/Play|Resume/"                # Regex match

# Scroll element into view
./tv-remote.js scroll --text "Episode 5"
./tv-remote.js scroll --selector ".episode" --nth 4

# Get text from element
./tv-remote.js get-text --selector "h1"
./tv-remote.js get-text --text "Episode" --nth 0

# With conditions (pre/post)
./tv-remote.js click --text "Play" --postcondition playing
./tv-remote.js click-coordinates --x 584 --y 550 --double --postcondition fullscreen

# Playback control
./tv-remote.js play                    # Smart play (tries media key, space, k, play button, click video)
./tv-remote.js pause                   # Smart pause (tries media key, space, k, pause button, click video)
./tv-remote.js fullscreen              # Smart fullscreen (tries f-key, F11, double-click, UI button)

# Keyboard (low-level)
./tv-remote.js key --key space

# Status & Debugging
./tv-remote.js snapshot                # Page info, video status, and interactive elements
./tv-remote.js check-playing           # Wait for video to be playing (with snapshot on failure)

# OCR (legacy, less reliable)
./tv-remote.js detect

# Debugging
./tv-remote.js calibrate
```

## Direct cliclick Commands (Low-level mouse/keyboard control)

The `cliclick` command-line tool can be used directly for precise mouse and keyboard control:

```bash
# Play/Pause - click video center
cliclick c:864,500

# Volume control (macOS media keys)
cliclick kp:volume-up          # Volume up
cliclick kp:volume-down        # Volume down
cliclick kp:mute               # Mute

# Navigation
cliclick c:x,y                 # Click at coordinates
cliclick dc:x,y                # Double-click at coordinates
cliclick m:x,y                 # Move mouse to coordinates

# Keyboard keys
cliclick kp:space              # Space key (play/pause)
cliclick kp:play-pause         # Play/Pause media key
cliclick kp:arrow-right        # Skip forward
cliclick kp:arrow-left         # Skip backward
cliclick kp:esc                # Escape key
cliclick t:text                # Type text
```

Useful for play/pause when the video is already playing, or when you need to adjust system volume directly.

## Click Command Options

The `click` command is the primary way to interact with elements:

- `--selector` - CSS selector (default: `a,button,[role=button]`)
- `--text` - Filter by text content or aria-label (supports regex with `/pattern/`)
- `--exact` - Require exact text match instead of substring
- `--nth` - Click nth match (0-indexed) when multiple elements found
- `--wait` - Max time (ms) to wait for element (default: 5000)

The click command **auto-waits** up to 5 seconds for elements to appear, polling every 250ms. No need for manual sleeps between navigation and clicking.

## Conditions for --precondition and --postcondition

Both `click` and `click-coordinates` support conditions:

- `--precondition` - Must be true BEFORE clicking (fails fast, 500ms timeout)
- `--postcondition` - Wait for this AFTER clicking (default 5s timeout)

Available conditions:

- `playing` - Video is playing
- `paused` - Video is paused
- `fullscreen` - Browser is fullscreen
- `not-fullscreen` - Browser is not fullscreen
- `url-changed` - URL changed from before action
- `url:/watch` - URL contains "/watch"
- `el:.play-button` - Element with selector exists

## Recipes

**Chain commands with `&&`** to run them in sequence. If any command fails, the chain stops immediately and returns control to the agent. This is faster than running commands one at a time since it avoids LLM round-trips.

### Netflix

A basic flow might look like:

```bash
./tv-remote.js goto --url "https://www.netflix.com/search?q=motherland" && \
./tv-remote.js click --text "Motherland" --exact --nth 1 && \
./tv-remote.js click --selector button --text "/Play|Resume/" --postcondition "url:/watch" && \
./tv-remote.js fullscreen
```

**Detecting profile screen:** If clicking fails unexpectedly, you may be on the profile selection screen. The error output will include a snapshot showing elements like "Who's watching?" - select a profile first.

**Play/Pause in Fullscreen:**

When Netflix is in fullscreen mode, the playback controls are hidden. To play/pause:

```bash
# Move mouse to bottom to reveal controls, then click pause/play button
cliclick m:960,1000 && cliclick c:100,1040
```

The pause button is at the bottom left of the screen (around x:100, y:1040 on a 1920x1080 display). Moving the mouse to the bottom edge first triggers the controls to appear.

Alternatively, just press space to toggle play/pause:

```bash
cliclick kp:space
```

**Notes:**

- Netflix search shows both suggestion links and show tiles. The tiles have aria-labels but empty text content. Use `--exact --nth 1` to skip the suggestion and click the actual show tile.
- If you get redirected to the profile selection screen after navigating, the URL will contain `/browse` or show the profile picker.

### Channel 4

```bash
./tv-remote.js goto --url "https://www.channel4.com/programmes/first-dates" && \
./tv-remote.js click --selector button --text "Resume" && \
./tv-remote.js click --selector button --text "Play" --exact && \
./tv-remote.js click-coordinates --x 517 --y 400 --double --precondition playing --postcondition playing --postcondition fullscreen
```

Note: Channel 4 sometimes has an overlay that covers the video player controls. The fullscreen button exists but is hidden behind `<section class="all4-brandhubs-details__controls">`. Use double-click on the video center to go fullscreen instead. The `--precondition playing` ensures the video is playing before we try to go fullscreen, and `--postcondition playing` ensures we didn't accidentally pause it.

### BBC iPlayer

```bash
./tv-remote.js goto --url "https://www.bbc.co.uk/iplayer/search?q=the%20apprentice" && \
./tv-remote.js click --text "The Apprentice." --nth 0 && \
./tv-remote.js click --text "/Start watching|mins left/" --nth 0 && \
./tv-remote.js click --selector button --text "/^Play /" --postcondition playing --timeout 10000 && \
./tv-remote.js click-coordinates --x 517 --y 400 --double --precondition playing --postcondition fullscreen --postcondition playing
```

**Notes:**

- BBC iPlayer often has a 3-step navigation: Search results → Show page → Episode detail page
- On the show page, look for "Start watching" (fresh) or "X mins left" (resuming)
- On the episode page, click the "Play [Show Name]" button
- BBC iPlayer uses a nested shadow DOM for video (`smp-toucan-player > smp-playback > video`), which `isPlaying` now handles correctly

## Guidelines for AI Agents

### Finding Which Platform a Show Is On

If the user asks to watch a show but doesn't specify which streaming service, **use Google to find out**:

```bash
./tv-remote.js goto --url "https://www.google.com/search?q=watch+SHOW+NAME+streaming"
```

Then read the page text to see which platform is listed (Channel 4, Netflix, BBC iPlayer, etc.). Google results typically show the streaming service prominently at the top.

### Preferred Approach: Chain Commands

**Chain commands with `&&`** - click will auto-wait for elements and error messages include a snapshot if something goes wrong.

Example workflow:

```bash
./tv-remote.js goto --url "https://www.bbc.co.uk/iplayer/search?q=industry" && \
./tv-remote.js click --text "Industry" && \
./tv-remote.js click --selector button --text "/Play|Resume/" && \
./tv-remote.js fullscreen
```

### When click Finds Multiple Elements

If multiple elements match, click will error with a list of matches. Options:

1. Use `--exact` for exact text match
2. Use `--nth N` to pick which match (0-indexed)
3. Narrow with `--selector` (e.g., `--selector button`)
4. Use more specific text or regex

### Fullscreen Video

**Preferred:** Use the smart `fullscreen` command which tries multiple methods automatically:

```bash
./tv-remote.js fullscreen
```

This command:

1. Checks if already fullscreen (returns early)
2. Remembers if video was playing (to restore state)
3. Tries 'f' key (Netflix)
4. Tries F11 (browser standard)
5. Tries double-click center of window
6. Tries clicking a UI fullscreen button
7. Restores play/pause state if double-click toggled it

**Manual fallback** (if smart fullscreen fails): Double-click the video center with postconditions:

```bash
./tv-remote.js click-coordinates --x 500 --y 400 --double --precondition playing --postcondition fullscreen --postcondition playing
```

Note: Coordinates are relative to your screen. Use `./tv-remote.js snapshot` to find the video element position.

### Key Learnings

1. **click auto-waits**: No need for manual sleeps - click waits up to 5s for elements
2. **Text checks aria-label**: The `--text` filter checks both textContent and aria-label
3. **Use regex for Play/Resume**: `/Play|Resume/` handles both fresh plays and resuming
4. **Accessibility snapshot > OCR**: The `snapshot` command is far more reliable than `detect`
5. **Use postconditions for fullscreen**: `--postcondition fullscreen` ensures it worked
6. **Don't assume state**: Always check current status before acting - user may have changed fullscreen/playback state since your last command

### Don't Use

1. Playwright/Playwriter - banned (see above)
2. OCR for finding buttons - use accessibility snapshot instead
3. Manual sleeps - use click's auto-wait and postconditions instead
4. Raw coordinate clicks when text/selector would work

## Vision Detection History

The project has experimented with several vision/OCR solutions:

1. **Tesseract** - Tried but didn't work well
2. **Apple Vision** - Currently in use via `vision-detect.swift`, works for text but not icons
3. **Microsoft OmniParser** - Tried via Replicate API

The accessibility snapshot approach (`./tv-remote.js snapshot`) is now the preferred method as it queries the actual DOM rather than trying to read pixels.
