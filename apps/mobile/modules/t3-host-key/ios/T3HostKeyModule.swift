import ExpoModulesCore
import Foundation
import Network
import Security
#if canImport(UIKit)
import UIKit
#endif

public final class T3HostKeyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3HostKey")
    Events("forwarderChanged")

    OnCreate {
      T3PinnedForwarders.shared.setPortChangedObserver { [weak self] origin, localPort, token in
        self?.sendEvent("forwarderChanged", [
          "origin": origin,
          "forwarderOrigin": "http://127.0.0.1:\(localPort)",
          "token": token,
        ])
      }
    }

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
    /// the next async `trust` or `ensureForwarder` re-creates it.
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

    /// Ensures the loopback listener of a pinned origin is running (restarting it if iOS tore it
    /// down in the background) and returns its live origin and token.
    AsyncFunction("ensureForwarder") { (origin: String) async throws -> [String: Any]? in
      guard let (host, port) = try? Self.parse(origin),
            HostKeyPins.shared.pin(host: host, port: port) != nil else { return nil }
      let forwarder = T3PinnedForwarders.shared.forwarder(host: host, port: port)
      let localPort = try await forwarder.ensureListening()
      return [
        "forwarderOrigin": "http://127.0.0.1:\(localPort)",
        "token": T3PinnedForwarders.shared.token,
      ]
    }

    OnDestroy {
      T3PinnedForwarders.shared.setPortChangedObserver(nil)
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

private struct NetworkPathSignature: Equatable {
  let status: NWPath.Status
  let interfaces: [String]
  let gateways: [String]

  init(_ path: NWPath) {
    status = path.status
    interfaces = path.availableInterfaces.map { "\($0.name):\($0.type)" }
    gateways = path.gateways.map { String(describing: $0) }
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
  private var portChangedObserver: ((String, UInt16, String) -> Void)?
  private let pathMonitorQueue = DispatchQueue(label: "com.t3tools.host-key.path-monitor")
  private var pathMonitor: NWPathMonitor?
  private var lastPathSignature: NetworkPathSignature?
  private var lastForegroundRecoveryAt: Date?
  #if canImport(UIKit)
  private var lifecycleObservers: [NSObjectProtocol] = []
  #endif

  private init() {
    startMonitoring()
  }

  func setPortChangedObserver(_ observer: ((String, UInt16, String) -> Void)?) {
    lock.withLock { portChangedObserver = observer }
  }

  func forwarder(host: String, port: Int) -> T3PinnedForwarder {
    let origin = Self.origin(host: host, port: port)
    return lock.withLock {
      let key = "\(host):\(port)"
      if let existing = forwarders[key] { return existing }
      let forwarder = T3PinnedForwarder(host: host, port: port, token: token)
      forwarder.setPortChangedHandler { [weak self] newPort in
        guard let self else { return }
        let observer = self.lock.withLock { self.portChangedObserver }
        observer?(origin, newPort, self.token)
      }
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

  private func startMonitoring() {
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { [weak self] path in
      self?.handlePathUpdate(path)
    }
    pathMonitor = monitor
    monitor.start(queue: pathMonitorQueue)

    #if canImport(UIKit)
    let center = NotificationCenter.default
    let notifications: [Notification.Name] = [
      UIApplication.willEnterForegroundNotification,
      UIApplication.didBecomeActiveNotification,
    ]
    lifecycleObservers = notifications.map { name in
      center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
        self?.handleEnterForeground()
      }
    }
    #endif
  }

  private func handlePathUpdate(_ path: NWPath) {
    let signature = NetworkPathSignature(path)
    let (all, interfaceChanged): ([T3PinnedForwarder], Bool) = lock.withLock {
      guard let previous = lastPathSignature else {
        lastPathSignature = signature
        return ([], false)
      }
      guard previous != signature else { return ([], false) }
      lastPathSignature = signature
      let switched = signature.interfaces != previous.interfaces
        || signature.gateways != previous.gateways
        || (previous.status != .satisfied && signature.status == .satisfied)
      return (Array(forwarders.values), switched)
    }
    for forwarder in all {
      forwarder.handleNetworkPathChange(interfaceChanged: interfaceChanged)
    }
  }

  private func handleEnterForeground() {
    let all: [T3PinnedForwarder] = lock.withLock {
      let now = Date()
      if let last = lastForegroundRecoveryAt, now.timeIntervalSince(last) < 0.5 {
        return []
      }
      lastForegroundRecoveryAt = now
      return Array(forwarders.values)
    }
    for forwarder in all {
      forwarder.handleEnterForeground()
    }
  }

  private static func origin(host: String, port: Int) -> String {
    let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    return port == 443 ? "https://\(formattedHost)" : "https://\(formattedHost):\(port)"
  }
}
