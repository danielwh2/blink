/**
 * Runs on-device macOS Vision text recognition (`VNRecognizeTextRequest`) on the
 * Apple Neural Engine so OCR never needs to load Florence-2 into Chromium WebGPU.
 *
 * Modes:
 *   pond-vision-ocr available           exits 0 when Vision OCR is runnable
 *   pond-vision-ocr <image-path>        prints JSON result for one image and exits
 *   pond-vision-ocr --serve             newline-delimited JSON stdin -> stdout loop
 */
import Foundation
import ImageIO
import Vision

struct ServeRequest: Decodable {
    let id: Int
    let path: String
    let maxEdge: Int?
}

struct OcrResponse: Encodable {
    let id: Int?
    let ok: Bool
    let text: String?
    let reason: String?
}

let defaultMaxEdge = 2048

func emitJson(_ response: OcrResponse) {
    let encoder = JSONEncoder()
    guard let data = try? encoder.encode(response) else {
        let fallback = #"{"ok":false,"reason":"encode_failed"}"# + "\n"
        FileHandle.standardOutput.write(Data(fallback.utf8))
        return
    }
    var line = data
    line.append(0x0A)
    FileHandle.standardOutput.write(line)
}

func loadCgImage(at path: String, maxEdge: Int) -> CGImage? {
    let url = URL(fileURLWithPath: path)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, [
        kCGImageSourceShouldCache: false
    ] as CFDictionary) else {
        return nil
    }
    let clampedMaxEdge = max(256, min(maxEdge, 4096))
    let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceShouldCacheImmediately: false,
        kCGImageSourceThumbnailMaxPixelSize: clampedMaxEdge,
    ]
    if let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
        return thumb
    }
    return CGImageSourceCreateImageAtIndex(source, 0, [
        kCGImageSourceShouldCache: false
    ] as CFDictionary)
}

func recognizeText(at path: String, maxEdge: Int) -> (ok: Bool, text: String?, reason: String?) {
    return autoreleasepool {
        guard FileManager.default.fileExists(atPath: path) else {
            return (false, nil, "missing")
        }
        guard let cgImage = loadCgImage(at: path, maxEdge: maxEdge) else {
            return (false, nil, "unsupported_media")
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = true
        let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return (false, nil, "vision_failed")
        }
        let observations = request.results ?? []
        let lines = observations.compactMap { observation in
            observation.topCandidates(1).first?.string.trimmingCharacters(in: .whitespacesAndNewlines)
        }.filter { !$0.isEmpty }
        return (true, lines.joined(separator: "\n"), nil)
    }
}

func runServerLoop() {
    let decoder = JSONDecoder()
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let req = try? decoder.decode(ServeRequest.self, from: data) else {
            emitJson(OcrResponse(id: nil, ok: false, text: nil, reason: "invalid_request"))
            continue
        }
        let result = recognizeText(at: req.path, maxEdge: req.maxEdge ?? defaultMaxEdge)
        emitJson(OcrResponse(id: req.id, ok: result.ok, text: result.text, reason: result.reason))
    }
}

let args = CommandLine.arguments
if args.count >= 2 && args[1] == "available" {
    exit(0)
}
if args.count >= 2 && args[1] == "--serve" {
    runServerLoop()
    exit(0)
}
if args.count >= 2 {
    let maxEdge = args.count >= 3 ? (Int(args[2]) ?? defaultMaxEdge) : defaultMaxEdge
    let result = recognizeText(at: args[1], maxEdge: maxEdge)
    emitJson(OcrResponse(id: nil, ok: result.ok, text: result.text, reason: result.reason))
    exit(result.ok ? 0 : 1)
}
runServerLoop()
exit(0)
