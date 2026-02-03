#!/usr/bin/env swift
import Foundation
import Vision
import AppKit

let outputDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("src/tv-remote/output")
let screenshotPath = outputDir.appendingPathComponent("screen.png").path

// Ensure output directory exists
try? FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

// Get all displays
func getDisplays() -> [CGDirectDisplayID] {
    var displayCount: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &displayCount)
    
    var displays = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
    CGGetActiveDisplayList(displayCount, &displays, nil)
    
    return displays
}

// Find which display index (1-based) contains a point
func findDisplayIndexForPoint(x: CGFloat, y: CGFloat) -> Int? {
    let point = CGPoint(x: x, y: y)
    let displays = getDisplays()
    
    for (index, display) in displays.enumerated() {
        let bounds = CGDisplayBounds(display)
        if bounds.contains(point) {
            return index + 1  // Return 1-based index
        }
    }
    return nil
}

// Capture specific display and detect text
func captureAndDetect(displayIndex: Int? = nil, windowX: Int? = nil, windowY: Int? = nil) -> [String: Any] {
    // Remove old screenshot
    try? FileManager.default.removeItem(atPath: screenshotPath)
    
    // Determine which display to capture (1-based index for screencapture)
    var targetDisplayIndex = displayIndex
    if targetDisplayIndex == nil, let wx = windowX, let wy = windowY {
        targetDisplayIndex = findDisplayIndexForPoint(x: CGFloat(wx), y: CGFloat(wy))
    }
    
    // Take screenshot of specific display or main display
    let task = Process()
    task.launchPath = "/usr/sbin/screencapture"
    if let displayIdx = targetDisplayIndex {
        task.arguments = ["-D", String(displayIdx), "-x", screenshotPath]
    } else {
        task.arguments = ["-x", screenshotPath]
    }
    task.launch()
    task.waitUntilExit()
    
    // Load image
    guard let image = NSImage(contentsOfFile: screenshotPath),
          let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return ["error": "Failed to load screenshot"]
    }
    
    let requestHandler = VNImageRequestHandler(cgImage: cgImage)
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    
    do {
        try requestHandler.perform([request])
        
        var elements: [[String: Any]] = []
        if let observations = request.results {
            for observation in observations {
                if let candidate = observation.topCandidates(1).first {
                    let boundingBox = observation.boundingBox
                    let imageWidth = CGFloat(cgImage.width)
                    let imageHeight = CGFloat(cgImage.height)
                    
                    // Get screen scale factor (2.0 for Retina displays)
                    let scaleFactor = NSScreen.main?.backingScaleFactor ?? 2.0
                    
                    let x = boundingBox.origin.x * imageWidth
                    let y = boundingBox.origin.y * imageHeight
                    let width = boundingBox.width * imageWidth
                    let height = boundingBox.height * imageHeight
                    
                    // Vision uses bottom-left origin, convert to top-left
                    let screenY = imageHeight - y - height
                    
                    // Convert from Retina pixels to screen points
                    elements.append([
                        "text": candidate.string,
                        "confidence": candidate.confidence,
                        "x": Int((x + width/2) / scaleFactor),
                        "y": Int((screenY + height/2) / scaleFactor),
                        "width": Int(width / scaleFactor),
                        "height": Int(height / scaleFactor)
                    ])
                }
            }
        }
        
        return [
            "success": true,
            "imageSize": [cgImage.width, cgImage.height],
            "elements": elements
        ]
    } catch {
        return ["error": error.localizedDescription]
    }
}

// Find element by text
func findElement(text: String) -> [String: Any]? {
    let result = captureAndDetect()
    guard let elements = result["elements"] as? [[String: Any]] else {
        return nil
    }
    
    let searchLower = text.lowercased()
    for element in elements {
        if let elementText = element["text"] as? String,
           elementText.lowercased().contains(searchLower) {
            return element
        }
    }
    return nil
}

// Parse window position from arguments (if provided)
func parseWindowPosition(args: [String]) -> (x: Int, y: Int)? {
    if let xIndex = args.firstIndex(of: "--window-x"),
       let yIndex = args.firstIndex(of: "--window-y"),
       xIndex + 1 < args.count,
       yIndex + 1 < args.count,
       let x = Int(args[xIndex + 1]),
       let y = Int(args[yIndex + 1]) {
        return (x, y)
    }
    return nil
}

// Main
let args = CommandLine.arguments
if args.count < 2 {
    print("Usage: vision-detect.swift [capture|find <text>] [--window-x <x> --window-y <y>]")
    exit(1)
}

let command = args[1]
let windowPos = parseWindowPosition(args: args)

switch command {
case "capture":
    let result = captureAndDetect(windowX: windowPos?.x, windowY: windowPos?.y)
    print(String(data: try! JSONSerialization.data(withJSONObject: result), encoding: .utf8)!)
    
case "find":
    guard args.count >= 3 else {
        print("Usage: vision-detect.swift find <text>")
        exit(1)
    }
    let searchText = args[2]
    if let element = findElement(text: searchText) {
        print(String(data: try! JSONSerialization.data(withJSONObject: ["found": true, "element": element]), encoding: .utf8)!)
    } else {
        print(String(data: try! JSONSerialization.data(withJSONObject: ["found": false]), encoding: .utf8)!)
    }
    
default:
    print("Unknown command: \(command)")
    exit(1)
}
