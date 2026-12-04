import ExpoModulesCore
import Foundation
import Security

public final class T3HostKeyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3HostKey")

    /// Pins `origin` and returns its forwarder, plus whether a handshake under this pin already
    /// showed another key.
    AsyncFunction("trust") { (origin: String, pin: String) async throws -> [String: Any] in
      let (host, port) = try Self.parse(origin)
      HostKeyPins.shared.trust(host: host, port: port, pin: pin)
      let forwarder = T3PinnedForwarders.shared.forwarder(host: host, port: port)
      let localPort = try await forwarder.ensureListening()
      return [
        "forwarderOrigin": "http://127.0.0.1:\(localPort)",
        "token": T3PinnedForwarders.shared.token,
        "mismatch": HostKeyPins.shared.hasMismatch(host: host, port: port),
      ]
    }

    Function("forgetMismatch") { (origin: String) in
      guard let (host, port) = try? Self.parse(origin) else { return }
      HostKeyPins.shared.forgetMismatch(host: host, port: port)
    }

    OnDestroy {
      T3PinnedForwarders.shared.stopAll()
    }
  }

  private static func parse(_ origin: String) throws -> (String, Int) {
    guard let url = URL(string: origin), url.scheme == "https", let host = url.host, !host.isEmpty else {
      throw InvalidOriginException(origin)
    }
    return (host.lowercased(), url.port ?? 443)
  }
}

private final class InvalidOriginException: GenericException<String> {
  override var reason: String { "A pinned host needs an https origin, not \(param)" }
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

  func stopAll() {
    let all = lock.withLock { () -> [T3PinnedForwarder] in
      defer { forwarders = [:] }
      return Array(forwarders.values)
    }
    for forwarder in all { forwarder.stop() }
  }
}
