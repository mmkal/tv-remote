#!/usr/bin/env swift
import Foundation
import Vision
import AppKit

let outputDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("src/tv-remote/output")
let screenshotPath = outputDir.appendingPathComponent("screen.png").path

// Ensure output directory exists
try? FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

// Capture screen and detect text using Apple Vision
func captureAndDetect() -> [String: Any] {
    // Remove old screenshot
    try? FileManager.default.removeItem(atPath: screenshotPath)
    
    // Take screenshot
    let task = Process()
    task.launchPath = "/usr/sbin/screencapture"
    task.arguments = ["-x", screenshotPath]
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

// Main
let args = CommandLine.arguments
if args.count < 2 {
    print("Usage: vision-detect.swift [capture|find <text>]")
    exit(1)
}

let command = args[1]

switch command {
case "capture":
    let result = captureAndDetect()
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
