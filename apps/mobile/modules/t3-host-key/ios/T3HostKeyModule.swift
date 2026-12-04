import ExpoModulesCore
import Foundation
import Security

/// [INPUT]: Expo calls and HTTPS origins supplied by the connection catalog.
/// [OUTPUT]: Pin registration, refusal status and listener addresses.
/// [POS]: iOS boundary for the pin registry and the forwarder.
/// [PROTOCOL]: Update this header on change, then check AGENTS.md
public final class T3HostKeyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3HostKey")

    /// Pins `origin` and returns its forwarder, plus whether a handshake under this pin already
    /// showed another key.
    AsyncFunction("trust") { (origin: String, pin: String) async throws -> [String: Any] in
      let (host, port) = try Self.parse(origin)
      guard pin.range(of: "^sha256/[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else {
        throw InvalidPinException()
      }
      HostKeyPins.shared.trust(host: host, port: port, pin: pin)
      let forwarder = T3PinnedForwarders.shared.forwarder(host: host, port: port)
      let localPort = try await forwarder.ensureListening()
      return [
        "forwarderOrigin": "http://127.0.0.1:\(localPort)",
        "token": T3PinnedForwarders.shared.token,
        "mismatch": HostKeyPins.shared.hasMismatch(host: host, port: port),
      ]
    }

    Function("hasMismatch") { (origin: String) -> Bool in
      guard let (host, port) = try? Self.parse(origin) else { return false }
      return HostKeyPins.shared.hasMismatch(host: host, port: port)
    }

    Function("isPinned") { (origin: String) -> Bool in
      guard let (host, port) = try? Self.parse(origin) else { return false }
      return HostKeyPins.shared.pin(host: host, port: port) != nil
    }

    /// Recovers the forwarder of a pinned origin after a JS reload dropped the module state.
    /// Returns nil when the native listener is not running; callers must fail closed until
    /// the next async `trust` re-creates it.
    Function("forwarder") { (origin: String) -> [String: Any]? in
      guard let (host, port) = try? Self.parse(origin),
            HostKeyPins.shared.pin(host: host, port: port) != nil,
            let forwarder = T3PinnedForwarders.shared.existing(host: host, port: port),
            let localPort = forwarder.listeningPort() else { return nil }
      return [
        "forwarderOrigin": "http://127.0.0.1:\(localPort)",
        "token": T3PinnedForwarders.shared.token,
      ]
    }

    OnDestroy {
      T3PinnedForwarders.shared.stopAll()
    }
  }

  private static func parse(_ origin: String) throws -> (String, Int) {
    guard let url = URL(string: origin), url.scheme == "https", let host = url.host, !host.isEmpty,
          url.user == nil, url.password == nil, (1...65535).contains(url.port ?? 443) else {
      throw InvalidOriginException(origin)
    }
    return (host.lowercased(), url.port ?? 443)
  }
}

private final class InvalidPinException: Exception {
  override var reason: String { "Invalid host key pin" }
}

private final class InvalidOriginException: GenericException<String> {
  override var reason: String { "A pinned host needs an HTTPS origin" }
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

  func stopAll() {
    let all = lock.withLock { () -> [T3PinnedForwarder] in
      defer { forwarders = [:] }
      return Array(forwarders.values)
    }
    for forwarder in all { forwarder.stop() }
  }
}
