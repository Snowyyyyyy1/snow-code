internal import Foundation
internal import NitroModules
internal import Security

/// A pinned origin is reached only through its loopback forwarder (HTTP) or a socket that answers
/// its own TLS challenge (WebSocket), so the system's CA trust never decides for it.
extension HybridT3Platform {
  func trustHostKey(origin: String, pin: String) throws -> any Promise<HostKeyForwarder> {
    let (host, port) = try PinnedOrigin.parse(origin)
    guard pin.range(of: "^sha256/[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else {
      throw RuntimeError("Invalid host key pin")
    }
    HostKeyPins.shared.trust(host: host, port: port, pin: pin)
    let forwarder = T3PinnedForwarders.shared.forwarder(host: host, port: port)
    return .async {
      let localPort = try await forwarder.ensureListening()
      return HostKeyForwarder(
        forwarderOrigin: "http://127.0.0.1:\(localPort)",
        token: T3PinnedForwarders.shared.token,
        mismatch: HostKeyPins.shared.hasMismatch(host: host, port: port)
      )
    }
  }

  func isHostKeyPinned(origin: String) throws -> Bool {
    guard let (host, port) = try? PinnedOrigin.parse(origin) else { return false }
    return HostKeyPins.shared.pin(host: host, port: port) != nil
  }

  func hostKeyMismatch(origin: String) throws -> Bool {
    guard let (host, port) = try? PinnedOrigin.parse(origin) else { return false }
    return HostKeyPins.shared.hasMismatch(host: host, port: port)
  }

  /// Recovers a pinned origin's forwarder after a JS reload; nil while its listener is down.
  func hostKeyForwarder(origin: String) throws -> HostKeyForwarder? {
    guard let (host, port) = try? PinnedOrigin.parse(origin),
      HostKeyPins.shared.pin(host: host, port: port) != nil,
      let forwarder = T3PinnedForwarders.shared.existing(host: host, port: port),
      let localPort = forwarder.listeningPort()
    else { return nil }
    return HostKeyForwarder(
      forwarderOrigin: "http://127.0.0.1:\(localPort)",
      token: T3PinnedForwarders.shared.token,
      mismatch: HostKeyPins.shared.hasMismatch(host: host, port: port)
    )
  }
}

enum PinnedOrigin {
  static func parse(_ origin: String) throws -> (String, Int) {
    guard let url = URL(string: origin), url.scheme == "https", let host = url.host, !host.isEmpty,
      url.user == nil, url.password == nil, (1...65535).contains(url.port ?? 443)
    else {
      throw RuntimeError("A pinned host needs an HTTPS origin")
    }
    return (host.lowercased(), url.port ?? 443)
  }
}

/// One forwarder per pinned origin, all sharing this launch's path token.
final class T3PinnedForwarders {
  static let shared = T3PinnedForwarders()

  let token: String = {
    var bytes = [UInt8](repeating: 0, count: 32)
    precondition(SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess)
    return Data(bytes).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }()

  private let lock = NSLock()
  private var forwarders: [String: T3PinnedForwarder] = [:]

  func forwarder(host: String, port: Int) -> T3PinnedForwarder {
    lock.withLock {
      let key = "\(host):\(port)"
      if let existing = forwarders[key] { return existing }
      let forwarder = T3PinnedForwarder(host: host, port: port, token: token)
      forwarders[key] = forwarder
      return forwarder
    }
  }

  func existing(host: String, port: Int) -> T3PinnedForwarder? {
    lock.withLock { forwarders["\(host):\(port)"] }
  }
}
