# TV Remote

Hands-free browser automation for streaming services. Uses Apple Vision to read text from your screen and click on it.

## Quick Start

```bash
# Navigate and find
./tv-remote.js goto "https://www.netflix.com/search?q=runaway"
./tv-remote.js find "Runaway"
./tv-remote.js key space

# Or use keyboard shortcuts
./tv-remote.js key arrow-down
./tv-remote.js key return
./tv-remote.js fullscreen
```

## Commands

- `goto <url>` - Navigate to URL
- `find <text>` - Find text on screen and click it
- `detect` - Show all detected text
- `key <name>` - Press key (space, esc, arrow-down, return, f11)
- `click <x> <y>` - Click at coordinates
- `fullscreen` - Toggle fullscreen
- `info` - Get Chrome window info

## Requirements

- macOS with Apple Vision framework
- Google Chrome
- `cliclick` (install via `brew install cliclick`)

## How It Works

1. Captures screenshot using `screencapture`
2. Uses Apple Vision to detect text and coordinates
3. Filters to Chrome window area
4. Clicks using `cliclick`

## Output

Screenshots and temp files go to `~/src/tv-remote/output/` (gitignored).
