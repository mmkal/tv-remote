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
2. Install deps: `npm install`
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
./tv-remote.js info                    # Get Chrome URL, title, position

# Click by coordinates
./tv-remote.js click --x 500 --y 400
./tv-remote.js click --x 500 --y 400 --double   # Double-click

# Click by text or CSS selector (PREFERRED)
./tv-remote.js jsclick --target "Play"
./tv-remote.js jsclick --target ".play-button" --selector

# With conditions (pre/post)
./tv-remote.js jsclick --target "Play" --postcondition playing
./tv-remote.js click --x 584 --y 550 --double --postcondition fullscreen

# Keyboard
./tv-remote.js key --key space
./tv-remote.js fullscreen              # Toggle fullscreen (F11)

# Status
./tv-remote.js status                  # Full status (URL, playing, fullscreen)
./tv-remote.js is-playing
./tv-remote.js is-fullscreen

# Accessibility snapshot (PREFERRED for finding elements)
./tv-remote.js snapshot
./tv-remote.js snapshot --filter "play"

# OCR (legacy, less reliable)
./tv-remote.js detect

# Debugging
./tv-remote.js calibrate
```

## Conditions for --precondition and --postcondition

Both `click` and `jsclick` support conditions:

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

Examples:
```bash
# Click play and wait for video to start
./tv-remote.js jsclick --target "Play" --postcondition playing

# Double-click video center and wait for fullscreen
./tv-remote.js click --x 584 --y 550 --double --postcondition fullscreen

# Only click if we're on a video page
./tv-remote.js jsclick --target "Play" --precondition "url:/watch" --postcondition playing
```

## Guidelines for AI Agents

### Preferred Approach: Accessibility Snapshot + jsclick

**Use `snapshot` to find elements, then `jsclick` to click them.**

Example workflow:
```bash
# 1. Navigate to the page
./tv-remote.js goto --url "https://www.bbc.co.uk/iplayer/search?q=industry"

# 2. Find the show using snapshot
./tv-remote.js snapshot --filter "Industry"
# Output: link: "Industry. Description: Five graduates want a job..." [210,369]

# 3. Click by text (preferred) or coordinates (fallback)
./tv-remote.js jsclick --target "Industry"
# OR: ./tv-remote.js click --x 210 --y 369

# 4. Find and click play
./tv-remote.js jsclick --target "Play" --postcondition playing

# 5. Go fullscreen
./tv-remote.js click --x 584 --y 550 --double --postcondition fullscreen
```

### When jsclick Finds Multiple Elements

If multiple elements match, jsclick will error with a list of matches. Either:
1. Use more specific text (e.g., "Play Episode 1" instead of "Play")
2. Use CSS selector mode: `./tv-remote.js jsclick --target ".primary-play-btn" --selector`

### Fullscreen Video

- **Netflix**: Double-click the center of the video player
- **BBC iPlayer**: Double-click the center of the video player
- **Channel 4**: Double-click the center of the video player

### Key Learnings

1. **jsclick > coordinate click**: Text/selector clicking is more reliable than coordinates
2. **Accessibility snapshot > OCR**: The `snapshot` command is far more reliable than `detect`
3. **Use postconditions**: Don't assume clicks worked - verify with `--postcondition playing` etc.
4. **Icon buttons need selectors**: Play icons often need CSS selectors, not text search

### Don't Use

1. Playwright/Playwriter - banned (see above)
2. OCR for finding buttons - use accessibility snapshot instead
3. Raw coordinate clicks when text/selector would work

## Vision Detection History

The project has experimented with several vision/OCR solutions:

1. **Tesseract** - Tried but didn't work well
2. **Apple Vision** - Currently in use via `vision-detect.swift`, works for text but not icons
3. **Microsoft OmniParser** - Tried via Replicate API

The accessibility snapshot approach (`./tv-remote.js snapshot`) is now the preferred method as it queries the actual DOM rather than trying to read pixels.
