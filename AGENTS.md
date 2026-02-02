# TV Remote - Agent Instructions

## Project Overview

This is a hands-free TV browser automation program that runs on a Mac Mini connected to a TV. It allows users to control streaming services like Netflix, BBC iPlayer, etc. without needing a keyboard or mouse.

## Key Architecture

- **Platform**: macOS (Mac Mini)
- **Browser**: Google Chrome (controlled via AppleScript)
- **Mouse Control**: `cliclick` command (install via `brew install cliclick`)
- **Screenshot**: `screencapture` command
- **Vision**: Apple Vision framework via `vision-detect.swift`

## Prerequisites

1. Install cliclick: `brew install cliclick`
2. **Enable Chrome JavaScript from Apple Events**:
   - Open Chrome
   - Go to **View > Developer > Allow JavaScript from Apple Events**
   - This allows querying the DOM for ARIA labels to find buttons that vision can't see (like play icons)

## IMPORTANT: Banned Technologies

**Playwright and Playwriter are explicitly BANNED from this project.**

- **Playwriter**: Cannot go fullscreen, has authentication issues
- **Playwright**: Difficult to log into streaming services, requires complex setup

Never suggest, implement, or explain code using these tools.

## Key Files

- `tv-remote.js` - Main controller (Node.js)
- `vision-detect.swift` - Apple Vision text detection script
- `calibrate.html` - Calibration page for testing click accuracy
- `output/` - Screenshots and temp files (gitignored)

## Commands

```bash
# Navigation
./tv-remote.js goto "https://www.netflix.com/search?q=runaway"
./tv-remote.js find "Runaway"        # Find via OCR and click (less reliable)

# Accessibility (PREFERRED - more reliable than OCR)
./tv-remote.js snapshot              # Show all interactive elements with positions
./tv-remote.js snapshot "play"       # Filter for elements matching "play"
./tv-remote.js aria "play"           # Query ARIA labels (JSON output)
./tv-remote.js click-aria "play"     # Find by ARIA label and click

# Control
./tv-remote.js click 500 400         # Click at coordinates
./tv-remote.js dblclick 500 400      # Double-click (for fullscreen on video)
./tv-remote.js key space             # Press key
./tv-remote.js fullscreen            # Toggle fullscreen (F11)
./tv-remote.js info                  # Get Chrome window info

# JavaScript clicking (MORE RELIABLE than cliclick)
./tv-remote.js js-click "Play"       # Click element by text/aria-label via JS

# Status checks
./tv-remote.js is-playing            # Check if video is playing
./tv-remote.js is-fullscreen         # Check if in fullscreen mode

# Click and verify (single command)
./tv-remote.js click-wait 210 369 --url-changes          # Click and wait for URL change
./tv-remote.js click-wait 584 550 --fullscreen --dblclick # Double-click and wait for fullscreen

# Debugging
./tv-remote.js detect                # Show OCR-detected text (less reliable)
./tv-remote.js calibrate             # Open calibration page
```

## Guidelines for AI Agents

### Preferred Approach: Accessibility Snapshot

**Use `./tv-remote.js snapshot` instead of OCR whenever possible.** It queries the DOM accessibility tree directly and is much more reliable than vision-based text detection.

Example workflow:
```bash
# 1. Navigate to the page
./tv-remote.js goto "https://www.bbc.co.uk/iplayer/search?q=industry"

# 2. Find the show using snapshot (shows clickable elements with coordinates)
./tv-remote.js snapshot "Industry"
# Output: link: "Industry. Description: Five graduates want a job..." [210,369]

# 3. Click at the coordinates
./tv-remote.js click 210 369

# 4. Find play button
./tv-remote.js snapshot "play"
# Output: button: "Play Industry. Series 4: 1. Tender." [205,575]

# 5. Click play
./tv-remote.js click 205 575

# 6. Double-click center of video for fullscreen
./tv-remote.js dblclick 584 550
```

### When Clicks Don't Register

Sometimes `cliclick` coordinate clicks don't work. In these cases, use JavaScript click via AppleScript:

```bash
osascript -e '
tell application "Google Chrome"
    tell active tab of front window
        execute javascript "
            const el = document.querySelector(\"[aria-label*=\\\"Play Industry\\\"]\");
            if (el) { el.click(); \"clicked\"; } else { \"not found\"; }
        "
    end tell
end tell'
```

### Fullscreen Video

- **Netflix**: Double-click the center of the video player
- **BBC iPlayer**: Double-click the center of the video player
- Use `./tv-remote.js dblclick <x> <y>` which includes a delay after focusing Chrome

### Key Learnings

1. **Accessibility snapshot > OCR**: The `snapshot` command is far more reliable than vision-based `detect` for finding interactive elements
2. **Icon buttons are invisible to OCR**: Play buttons, close buttons, etc. are often icons without text - use `snapshot` or `aria` commands
3. **Retina scaling**: Vision coordinates needed to be divided by scale factor (already fixed in code)
4. **Focus before clicking**: Double-click includes a delay after focusing Chrome to ensure clicks register
5. **JS click as fallback**: When coordinate clicks don't work, JavaScript `.click()` via AppleScript usually does

### Don't Use

1. Playwright/Playwriter - banned (see above)
2. OCR for finding buttons - use accessibility snapshot instead
3. `./tv-remote.js find` for icon buttons - it uses OCR which can't see icons

## Vision Detection History

The project has experimented with several vision/OCR solutions:

1. **Tesseract** - Tried but didn't work well
2. **Apple Vision** - Currently in use via `vision-detect.swift`, works for text but not icons
3. **Microsoft OmniParser** - Tried via Replicate API

The accessibility snapshot approach (`./tv-remote.js snapshot`) is now the preferred method as it queries the actual DOM rather than trying to read pixels.
