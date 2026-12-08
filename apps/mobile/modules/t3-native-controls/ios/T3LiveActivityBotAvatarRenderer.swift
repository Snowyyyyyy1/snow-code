import Foundation
import UIKit
import WebKit

/// Renders Bot avatars (character SVG, emoji badge, or uploaded picture) into 60x60 PNGs inside
/// the shared App Group directory so the Live Activity widget extension can display them inline.
@MainActor
final class T3LiveActivityBotAvatarRenderer {
  private static let avatarPixelSize: CGFloat = 60
  private static let avatarPointSize: CGFloat = 20
  private static let avatarScale: CGFloat = 3
  private static let subdirectoryName = "bot-avatars"

  private var activeWebView: WKWebView?
  private var activeNavigationDelegate: SVGNavigationDelegate?

  static func sanitizedFileName(for botId: String) -> String? {
    let trimmed = botId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
    let sanitized = trimmed.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
    let result = String(sanitized)
    return result.isEmpty ? nil : result
  }

  static func avatarsDirectory(in targetDirectory: String) throws -> URL {
    guard let baseUrl = URL(string: targetDirectory), baseUrl.isFileURL else {
      throw NSError(
        domain: "T3LiveActivityBotAvatar",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "Invalid widgets directory URL."]
      )
    }
    let dir = baseUrl.appendingPathComponent(subdirectoryName, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  func render(
    botId: String,
    kind: String,
    payload: String,
    colorHex: String?,
    targetDirectory: String
  ) async throws -> Bool {
    guard let safeId = Self.sanitizedFileName(for: botId) else {
      return false
    }
    let dir = try Self.avatarsDirectory(in: targetDirectory)
    let outputUrl = dir.appendingPathComponent("\(safeId).png")

    let image: UIImage?
    switch kind {
    case "svg":
      image = try await renderTransparentSvg(payload)
    case "emoji":
      image = renderEmoji(payload, backgroundHex: colorHex)
    case "image":
      image = renderCircularImage(base64: payload)
    default:
      return false
    }

    guard let rendered = image, let pngData = rendered.pngData() else {
      return false
    }
    try pngData.write(to: outputUrl, options: [.atomic])
    return true
  }

  func prune(activeBotIds: [String], targetDirectory: String) -> Int {
    guard let dir = try? Self.avatarsDirectory(in: targetDirectory),
          let contents = try? FileManager.default.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
          )
    else {
      return 0
    }
    let keep = Set(activeBotIds.compactMap { Self.sanitizedFileName(for: $0).map { "\($0).png" } })
    var removed = 0
    for url in contents where url.pathExtension.lowercased() == "png" {
      if !keep.contains(url.lastPathComponent) {
        if (try? FileManager.default.removeItem(at: url)) != nil {
          removed += 1
        }
      }
    }
    return removed
  }

  private func renderTransparentSvg(_ svgMarkup: String) async throws -> UIImage? {
    let config = WKWebViewConfiguration()
    config.suppressesIncrementalRendering = true
    let frame = CGRect(x: 0, y: 0, width: Self.avatarPointSize, height: Self.avatarPointSize)
    let webView = WKWebView(frame: frame, configuration: config)
    webView.isOpaque = false
    webView.backgroundColor = .clear
    webView.scrollView.isOpaque = false
    webView.scrollView.backgroundColor = .clear
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    self.activeWebView = webView

    defer {
      webView.navigationDelegate = nil
      self.activeNavigationDelegate = nil
      self.activeWebView = nil
    }

    let html = """
    <!doctype html>
    <html>
    <head>
    <meta name="viewport" content="width=\(Int(Self.avatarPointSize)), initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <style>
      html, body {
        margin: 0;
        padding: 0;
        width: 100%;
        height: 100%;
        background: transparent;
        overflow: hidden;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      svg {
        width: 100% !important;
        height: 100% !important;
        display: block;
      }
    </style>
    </head>
    <body>\(svgMarkup)</body>
    </html>
    """

    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      let delegate = SVGNavigationDelegate(continuation: continuation)
      self.activeNavigationDelegate = delegate
      webView.navigationDelegate = delegate
      webView.loadHTMLString(html, baseURL: nil)
    }

    let snapshotConfig = WKSnapshotConfiguration()
    snapshotConfig.rect = frame
    snapshotConfig.snapshotWidth = NSNumber(value: Double(Self.avatarPointSize))
    snapshotConfig.afterScreenUpdates = true

    return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UIImage?, Error>) in
      webView.takeSnapshot(with: snapshotConfig) { image, error in
        if let error {
          continuation.resume(throwing: error)
        } else {
          continuation.resume(returning: image)
        }
      }
    }
  }

  private func renderEmoji(_ emoji: String, backgroundHex: String?) -> UIImage? {
    let trimmed = emoji.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let size = CGSize(width: Self.avatarPointSize, height: Self.avatarPointSize)
    let format = UIGraphicsImageRendererFormat()
    format.scale = Self.avatarScale
    format.opaque = false
    let renderer = UIGraphicsImageRenderer(size: size, format: format)
    let bgColor = backgroundHex.flatMap(Self.color(fromHex:)) ?? UIColor.systemIndigo
    return renderer.image { ctx in
      let rect = CGRect(origin: .zero, size: size)
      UIBezierPath(ovalIn: rect).addClip()
      bgColor.setFill()
      ctx.fill(rect)

      let font = UIFont.systemFont(ofSize: Self.avatarPointSize * 0.62)
      let attributes: [NSAttributedString.Key: Any] = [.font: font]
      let textSize = (trimmed as NSString).size(withAttributes: attributes)
      let textRect = CGRect(
        x: (size.width - textSize.width) / 2,
        y: (size.height - textSize.height) / 2,
        width: textSize.width,
        height: textSize.height
      )
      (trimmed as NSString).draw(in: textRect, withAttributes: attributes)
    }
  }

  private func renderCircularImage(base64: String) -> UIImage? {
    guard let data = Data(base64Encoded: base64, options: [.ignoreUnknownCharacters]),
          let source = UIImage(data: data),
          source.size.width > 0,
          source.size.height > 0
    else {
      return nil
    }
    let size = CGSize(width: Self.avatarPointSize, height: Self.avatarPointSize)
    let format = UIGraphicsImageRendererFormat()
    format.scale = Self.avatarScale
    format.opaque = false
    let renderer = UIGraphicsImageRenderer(size: size, format: format)
    return renderer.image { _ in
      let rect = CGRect(origin: .zero, size: size)
      UIBezierPath(ovalIn: rect).addClip()
      let aspect = max(size.width / source.size.width, size.height / source.size.height)
      let drawWidth = source.size.width * aspect
      let drawHeight = source.size.height * aspect
      let drawRect = CGRect(
        x: (size.width - drawWidth) / 2,
        y: (size.height - drawHeight) / 2,
        width: drawWidth,
        height: drawHeight
      )
      source.draw(in: drawRect)
    }
  }

  private static func color(fromHex hex: String) -> UIColor? {
    let cleaned = hex.trimmingCharacters(in: CharacterSet(charactersIn: "# \t\r\n"))
    guard cleaned.count == 6, let value = UInt64(cleaned, radix: 16) else {
      return nil
    }
    let r = CGFloat((value >> 16) & 0xff) / 255.0
    let g = CGFloat((value >> 8) & 0xff) / 255.0
    let b = CGFloat(value & 0xff) / 255.0
    return UIColor(red: r, green: g, blue: b, alpha: 1.0)
  }
}

private final class SVGNavigationDelegate: NSObject, WKNavigationDelegate {
  private var continuation: CheckedContinuation<Void, Error>?

  init(continuation: CheckedContinuation<Void, Error>) {
    self.continuation = continuation
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    continuation?.resume()
    continuation = nil
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    continuation?.resume(throwing: error)
    continuation = nil
  }

  func webView(
    _ webView: WKWebView,
    didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    continuation?.resume(throwing: error)
    continuation = nil
  }
}
