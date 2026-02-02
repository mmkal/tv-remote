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

## ⚠️ IMPORTANT: Banned Technologies

**Playwright and Playwriter are explicitly BANNED from this project.**

- **Playwriter**: Cannot go fullscreen, has authentication issues
- **Playwright**: Difficult to log into streaming services, requires complex setup

Never suggest, implement, or explain code using these tools.

## Vision Detection History

The project has experimented with several vision/OCR solutions:

1. **Tesseract** - Tried but didn't work well
2. **Apple Vision** - Currently in use via `vision-detect.swift`
3. **Microsoft OmniParser** - Tried via Replicate API

The current approach uses Apple Vision framework with mixed success - ongoing work to improve text detection accuracy.

## Key Files

- `tv-remote.js` - Main controller (Node.js)
- `vision-detect.swift` - Apple Vision text detection script
- `output/` - Screenshots and temp files (gitignored)

## Commands

```bash
# Navigation
./tv-remote.js goto "https://www.netflix.com/search?q=runaway"
./tv-remote.js find "Runaway"

# Control
./tv-remote.js key space
./tv-remote.js fullscreen
./tv-remote.js detect    # Show detected text
./tv-remote.js info      # Get Chrome window info
```

## Guidelines for AI Agents

1. Never use Playwright/Playwriter - use AppleScript + cliclick instead
2. Prefer native macOS tools (screencapture, osascript)
3. The vision detection is a work in progress - improvements welcome
4. Output files go to `~/src/tv-remote/output/` (already gitignored)
