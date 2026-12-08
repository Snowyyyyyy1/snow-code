import Foundation
import Network

private let maxHeadBytes = 64 * 1024
private let maxLineBytes = 8 * 1024
private let readChunkBytes = 64 * 1024
private let maxClients = 64
private let maxIdleUpstreams = 6
// The host keeps idle sockets for 95 s; a reused one the relay dropped is retried once.
private let upstreamIdleSeconds: TimeInterval = 60
private let upstreamConnectTimeoutSeconds = 8
private let upstreamKeepaliveIdleSeconds = 10
private let upstreamKeepaliveIntervalSeconds = 3
private let upstreamKeepaliveCount = 3
private let viabilityGraceSeconds: TimeInterval = 2
// libsignal waits 5 s for an answer after a network change before it checks the interface.
private let pathProbeTimeoutSeconds: TimeInterval = 5
private let recoveryBaseDelaySeconds: TimeInterval = 0.25
private let recoveryMaxDelaySeconds: TimeInterval = 10
private let requestHeadTimeoutSeconds: TimeInterval = 10
private let transferIdleTimeoutSeconds: TimeInterval = 30
private let listenerStartTimeoutSeconds: TimeInterval = 3
private let crlf: [UInt8] = [13, 10]

enum ForwarderError: Error {
  case hostKeyMismatch
  case malformed
  case truncated
  case connectFailed
}

private let idleWatchdogQueue = DispatchQueue(label: "com.t3tools.host-key.idle")

/// Closes both ends after no byte moves in either direction; active one-way streams stay open.
private final class IdleWatchdog {
  private let idleTimeout: TimeInterval
  private let client: Wire
  private let timer: DispatchSourceTimer
  private let lock = NSLock()
  private var upstream: Wire?
  private var lastActivity = Date()
  private var headDeadline: Date?
  private var stopped = false

  init(idleTimeout: TimeInterval, client: Wire) {
    self.idleTimeout = idleTimeout
    self.client = client
    timer = DispatchSource.makeTimerSource(queue: idleWatchdogQueue)
    let interval = max(0.025, idleTimeout / 2)
    timer.schedule(deadline: .now() + idleTimeout, repeating: interval)
    timer.setEventHandler { [weak self] in self?.closeWhenIdle() }
    timer.resume()
  }

  func activity() {
    lock.withLock { lastActivity = Date() }
  }

  func armHeadDeadline(_ timeout: TimeInterval) {
    lock.withLock { headDeadline = Date().addingTimeInterval(timeout) }
  }

  func disarmHeadDeadline() {
    lock.withLock { headDeadline = nil }
  }

  func watchUpstream(_ wire: Wire) {
    wire.onActivity = { [weak self] in self?.activity() }
    lock.withLock { upstream = wire }
  }

  func unwatchUpstream(_ wire: Wire) {
    wire.onActivity = nil
    lock.withLock { if upstream === wire { upstream = nil } }
  }

  func stop() {
    lock.withLock { stopped = true }
    timer.cancel()
  }

  private func closeWhenIdle() {
    let wires: (client: Wire, upstream: Wire?)? = lock.withLock {
      guard !stopped else { return nil }
      let now = Date()
      let headExpired = headDeadline.map { now >= $0 } ?? false
      guard headExpired || now.timeIntervalSince(lastActivity) >= idleTimeout else { return nil }
      stopped = true
      return (client, upstream)
    }
    guard let wires else { return }
    timer.cancel()
    wires.client.close()
    wires.upstream?.close()
  }
}

private struct ActiveUpstream {
  let wire: Wire
  var upgraded: Bool
  var pinger: WebSocketPinger?
}

/// The interfaces of the device's current network path, most preferred first.
struct NetworkPathSnapshot: Equatable {
  let interfaces: [String]

  var preferredInterface: String? { interfaces.first }
}

/// What a network path change does to one upgraded upstream that is still open.
enum UpstreamPathVerdict: Equatable {
  /// Its interface left the path: nothing it sends can arrive.
  case close
  /// Its interface is still there: ping it and judge the answer later.
  case probe
}

extension UpstreamPathVerdict {
  /// An unknown interface is never treated as gone.
  static func afterPathChange(interface: String?, path: NetworkPathSnapshot) -> UpstreamPathVerdict {
    guard let interface, !path.interfaces.contains(interface) else { return .probe }
    return .close
  }

  /// Closes only when the host stayed silent and the socket is off the preferred interface,
  /// as libsignal does. A silent socket on the preferred interface waits for its own timeouts.
  static func probeExpired(answered: Bool, interface: String?, path: NetworkPathSnapshot) -> Bool {
    guard !answered, let interface, let preferred = path.preferredInterface else { return false }
    return interface != preferred
  }
}

final class T3PinnedForwarder {
  let host: String
  let port: Int
  private let token: String
  private let queue = DispatchQueue(label: "com.t3tools.host-key.forwarder")
  private let lock = NSLock()
  private var listener: NWListener?
  private var listening: Task<UInt16, Error>?
  private var boundPort: UInt16?
  private var clients = 0
  private var idle: [(wire: Wire, since: Date)] = []
  private var activeUpstreams: [ObjectIdentifier: ActiveUpstream] = [:]
  private var lastPath: NetworkPathSnapshot?
  private var recoveryTimer: DispatchSourceTimer?
  private var recoveryAttempt = 0
  private var hasStarted = false
  private var stopped = false
  private var onPortChangedHandler: ((UInt16) -> Void)?

  private let requestHeadTimeout: TimeInterval
  private let transferIdleTimeout: TimeInterval
  private let viabilityGrace: TimeInterval
  private let pathProbeTimeout: TimeInterval
  private let listenerStartTimeout: TimeInterval

  init(
    host: String,
    port: Int,
    token: String,
    requestHeadTimeout: TimeInterval = requestHeadTimeoutSeconds,
    transferIdleTimeout: TimeInterval = transferIdleTimeoutSeconds,
    viabilityGrace: TimeInterval = viabilityGraceSeconds,
    pathProbeTimeout: TimeInterval = pathProbeTimeoutSeconds,
    listenerStartTimeout: TimeInterval = listenerStartTimeoutSeconds
  ) {
    self.host = host
    self.port = port
    self.token = token
    self.requestHeadTimeout = requestHeadTimeout
    self.transferIdleTimeout = transferIdleTimeout
    self.viabilityGrace = viabilityGrace
    self.pathProbeTimeout = pathProbeTimeout
    self.listenerStartTimeout = listenerStartTimeout
  }

  func setPortChangedHandler(_ handler: ((UInt16) -> Void)?) {
    lock.withLock { onPortChangedHandler = handler }
  }

  private var upstreamOrigin: String { "https://\(authority)" }
  private var authority: String {
    let name = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    return port == 443 ? name : "\(name):\(port)"
  }

  /// Starts the listener, or restarts it on the same port after iOS tore it down in the
  /// background: URLs handed out earlier name that port. Falls back to an ephemeral port if iOS
  /// reclaimed the old one, and notifies observers so JS refreshes its cached loopback origin.
  func ensureListening() async throws -> UInt16 {
    enum EnsureAction {
      case ready(UInt16)
      case starting(Task<UInt16, Error>)
    }
    let (action, timer, staleListener): (EnsureAction, DispatchSourceTimer?, NWListener?) = lock.withLock {
      stopped = false
      hasStarted = true
      let pendingTimer = recoveryTimer
      recoveryTimer = nil
      recoveryAttempt = 0
      if let listener = self.listener, listener.state == .ready, let port = self.boundPort {
        return (.ready(port), pendingTimer, nil)
      }
      if let listening { return (.starting(listening), pendingTimer, nil) }
      let stale = self.listener
      self.listener = nil
      let task = Task { try await self.listen() }
      listening = task
      return (.starting(task), pendingTimer, stale)
    }
    timer?.cancel()
    staleListener?.cancel()
    switch action {
    case .ready(let port):
      return port
    case .starting(let task):
      defer {
        lock.withLock { if self.listening == task { self.listening = nil } }
      }
      return try await task.value
    }
  }

  /// The port of a live listener, or nil when it is down or still starting.
  func listeningPort() -> UInt16? {
    lock.withLock {
      guard let listener, listener.state == .ready else { return nil }
      return boundPort
    }
  }

  /// Closes and removes all pooled idle upstream sockets.
  @discardableResult
  func flushIdleUpstreams() -> Int {
    let drained: [(wire: Wire, since: Date)] = lock.withLock {
      defer { idle = [] }
      return idle
    }
    for entry in drained { entry.wire.close() }
    return drained.count
  }

  /// Reacts to a network path change without breaking sockets that still work. Idle sockets are
  /// flushed, and no active socket is reused. An upgraded pipe closes at once only when its
  /// interface left the path; any other pipe gets one WebSocket ping. It closes only when the host
  /// stays silent for `pathProbeTimeout` and the pipe is off the preferred interface. Moving to a
  /// better route stays with the JS supervisor, which opens the new session before it drops the
  /// old one (WWDC18 715).
  func handleNetworkPathChange(_ path: NetworkPathSnapshot) {
    struct Probe {
      let wire: Wire
      let pinger: WebSocketPinger?
      let receivedBefore: Int
    }
    struct PathReset {
      let drainedIdle: [(wire: Wire, since: Date)]
      let closeable: [Wire]
      let probes: [Probe]
      let taintable: [Wire]
      let shouldRecover: Bool
    }
    let reset = lock.withLock { () -> PathReset in
      let drained = idle
      idle = []
      lastPath = path
      var closeable: [Wire] = []
      var probes: [Probe] = []
      for entry in activeUpstreams.values where entry.upgraded {
        switch UpstreamPathVerdict.afterPathChange(interface: entry.wire.interfaceName, path: path) {
        case .close:
          closeable.append(entry.wire)
        case .probe:
          probes.append(Probe(wire: entry.wire, pinger: entry.pinger, receivedBefore: entry.wire.receivedChunks))
        }
      }
      let needsRecovery = hasStarted && !stopped && listener?.state != .ready && listening == nil
      return PathReset(
        drainedIdle: drained,
        closeable: closeable,
        probes: probes,
        taintable: activeUpstreams.values.map(\.wire),
        shouldRecover: needsRecovery
      )
    }
    for entry in reset.drainedIdle { entry.wire.close() }
    for wire in reset.taintable { wire.markShouldNotReuse() }
    for wire in reset.closeable { wire.close() }
    for probe in reset.probes {
      probe.pinger?.requestPing()
      queue.asyncAfter(deadline: .now() + pathProbeTimeout) { [weak self, weak wire = probe.wire] in
        guard let self, let wire, !wire.isClosed else { return }
        let expired = self.lock.withLock { () -> Bool in
          guard let latest = self.lastPath else { return false }
          return UpstreamPathVerdict.probeExpired(
            answered: wire.receivedChunks != probe.receivedBefore,
            interface: wire.interfaceName,
            path: latest
          )
        }
        if expired { wire.close() }
      }
    }
    if reset.shouldRecover { scheduleRecovery(immediate: true) }
  }

  /// Test hook: the interfaces under the upgraded pipes, which the path tests aim at.
  func upgradedUpstreamInterfacesForTesting() -> [String?] {
    lock.withLock { activeUpstreams.values.filter(\.upgraded).map(\.wire.interfaceName) }
  }

  /// Flushes sockets held across iOS background suspension and immediately restarts a listener
  /// that iOS tore down while suspended.
  func handleEnterForeground() {
    let (drainedIdle, shouldRecover) = lock.withLock { () -> ([(wire: Wire, since: Date)], Bool) in
      let drained = idle
      idle = []
      let needsRecovery = hasStarted && !stopped && listener?.state != .ready && listening == nil
      return (drained, needsRecovery)
    }
    for entry in drainedIdle { entry.wire.close() }
    if shouldRecover { scheduleRecovery(immediate: true) }
  }

  func stop() {
    let (listener, idle, active, timer) = lock.withLock {
      defer {
        self.stopped = true
        self.listener = nil
        self.listening = nil
        self.idle = []
        self.activeUpstreams = [:]
        self.recoveryTimer = nil
      }
      return (self.listener, self.idle, Array(self.activeUpstreams.values.map(\.wire)), self.recoveryTimer)
    }
    timer?.cancel()
    listener?.cancel()
    for entry in idle { entry.wire.close() }
    for wire in active { wire.close() }
  }

  private func listen() async throws -> UInt16 {
    let previousPort = lock.withLock { boundPort }
    let port: UInt16
    if let previousPort {
      do {
        port = try await startListener(requestedPort: previousPort)
      } catch {
        // iOS may have reclaimed the old port during suspension; fall back to an ephemeral port.
        port = try await startListener(requestedPort: nil)
      }
    } else {
      port = try await startListener(requestedPort: nil)
    }
    let portChangedCallback: ((UInt16) -> Void)? = lock.withLock {
      boundPort = port
      recoveryAttempt = 0
      return previousPort != nil && previousPort != port ? onPortChangedHandler : nil
    }
    portChangedCallback?(port)
    return port
  }

  private func startListener(requestedPort: UInt16?) async throws -> UInt16 {
    let tcp = NWProtocolTCP.Options()
    tcp.enableKeepalive = true
    tcp.noDelay = true
    let parameters = NWParameters(tls: nil, tcp: tcp)
    parameters.allowLocalEndpointReuse = true
    let requested = requestedPort.flatMap(NWEndpoint.Port.init(rawValue:)) ?? .any
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: requested)
    let listener = try NWListener(using: parameters)
    lock.withLock { self.listener = listener }
    listener.newConnectionHandler = { [weak self] connection in
      guard let self, self.admitClient() else { return connection.cancel() }
      let client = Wire(connection)
      connection.start(queue: self.queue)
      Task {
        await self.serve(client)
        self.lock.withLock { self.clients -= 1 }
      }
    }
    return try await awaitListenerStart(listener)
  }

  func awaitListenerStart(_ listener: NWListener, start: Bool = true) async throws -> UInt16 {
    let startTimer = DispatchSource.makeTimerSource(queue: queue)
    do {
      let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
        let started = Once()
        startTimer.schedule(deadline: .now() + listenerStartTimeout)
        startTimer.setEventHandler {
          if started.claim() {
            continuation.resume(throwing: ForwarderError.connectFailed)
          }
        }
        startTimer.resume()
        listener.stateUpdateHandler = { [weak self, weak listener] state in
          switch state {
          case .ready:
            if started.claim() {
              startTimer.cancel()
              continuation.resume(returning: listener?.port?.rawValue ?? 0)
            }
          case .waiting, .failed, .cancelled:
            if started.claim() {
              startTimer.cancel()
              continuation.resume(throwing: ForwarderError.connectFailed)
            } else if let self, let listener {
              self.dropped(listener)
            }
          default:
            break
          }
        }
        if start {
          listener.start(queue: queue)
        }
      }
      startTimer.cancel()
      return port
    } catch {
      startTimer.cancel()
      lock.withLock { if self.listener === listener { self.listener = nil } }
      listener.cancel()
      throw error
    }
  }

  /// Drops a failed/cancelled listener and schedules automatic self-healing unless `stop()` ran.
  private func dropped(_ failed: NWListener) {
    let shouldRecover = lock.withLock { () -> Bool in
      guard listener === failed else { return false }
      listener = nil
      listening = nil
      return hasStarted && !stopped
    }
    failed.cancel()
    if shouldRecover { scheduleRecovery(immediate: false) }
  }

  private func scheduleRecovery(immediate: Bool) {
    let (delay, oldTimer): (TimeInterval?, DispatchSourceTimer?) = lock.withLock {
      guard hasStarted, !stopped, listener?.state != .ready, listening == nil else {
        return (nil, nil)
      }
      let existing = recoveryTimer
      recoveryTimer = nil
      if immediate {
        recoveryAttempt = 0
        return (0, existing)
      }
      let attempt = recoveryAttempt
      recoveryAttempt = min(attempt + 1, 6)
      let base = min(recoveryMaxDelaySeconds, recoveryBaseDelaySeconds * pow(2.0, Double(attempt)))
      let jitter = Double.random(in: 0.75...1.25)
      return (base * jitter, existing)
    }
    oldTimer?.cancel()
    guard let delay else { return }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + delay)
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      let shouldRun = self.lock.withLock { () -> Bool in
        self.recoveryTimer = nil
        return self.hasStarted && !self.stopped && self.listener?.state != .ready && self.listening == nil
      }
      guard shouldRun else { return }
      Task {
        do {
          _ = try await self.ensureListening()
        } catch {
          self.scheduleRecovery(immediate: false)
        }
      }
    }
    let replaced: DispatchSourceTimer? = lock.withLock {
      guard hasStarted, !stopped else { return timer }
      let previous = recoveryTimer
      recoveryTimer = timer
      return previous
    }
    replaced?.cancel()
    if replaced !== timer { timer.resume() }
  }

  /// Test hook: simulates iOS cancelling/failing the listener in the background.
  func simulateListenerDropForTesting() {
    let current = lock.withLock { listener }
    current?.cancel()
  }

  /// Test hook: simulates iOS moving a live listener into `.waiting` (for example after suspension).
  func simulateListenerWaitingForTesting() {
    let current = lock.withLock { listener }
    current?.stateUpdateHandler?(.waiting(.posix(.EADDRINUSE)))
  }

  /// Test hook: whether a startup task is currently in flight.
  func isStartingForTesting() -> Bool {
    lock.withLock { listening != nil }
  }

  private func admitClient() -> Bool {
    lock.withLock {
      guard clients < maxClients else { return false }
      clients += 1
      return true
    }
  }

  // MARK: Requests

  private func serve(_ client: Wire) async {
    let watchdog = IdleWatchdog(idleTimeout: transferIdleTimeout, client: client)
    client.onActivity = { [weak watchdog] in watchdog?.activity() }
    defer {
      watchdog.stop()
      client.close()
    }
    do {
      while true {
        watchdog.armHeadDeadline(requestHeadTimeout)
        guard let bytes = try await client.readHead() else { return }
        watchdog.disarmHeadDeadline()
        guard let request = HttpHead(bytes), let upstreamHead = rewriteRequest(request) else {
          try await client.write(Self.response("403 Forbidden"))
          return
        }
        guard try await exchange(request, upstreamHead, client, watchdog) else { return }
      }
    } catch {
      return
    }
  }

  /// Sends one request and relays its response. Returns whether the client may send another.
  private func exchange(
    _ request: HttpHead,
    _ upstreamHead: HttpHead,
    _ client: Wire,
    _ watchdog: IdleWatchdog
  ) async throws -> Bool {
    if HostKeyPins.shared.hasMismatch(host: host, port: port) {
      try await client.write(Self.response("502 Bad Gateway", body: "host key mismatch"))
      return false
    }
    let requestFraming = try request.requestFraming()
    if request.expectsContinue { try await client.write(Array("HTTP/1.1 100 Continue\r\n\r\n".utf8)) }

    let upstream: Wire
    let response: HttpHead
    do {
      (upstream, response) = try await send(upstreamHead, framing: requestFraming, client: client, watchdog: watchdog)
    } catch ForwarderError.hostKeyMismatch {
      try await client.write(Self.response("502 Bad Gateway", body: "host key mismatch"))
      return false
    } catch {
      try await client.write(Self.response("502 Bad Gateway"))
      return false
    }

    let framing = response.responseFraming(requestMethod: request.method)
    do {
      try await client.write(rewriteResponse(response, target: upstreamHead.requestLine?.1 ?? "/").bytes)
      if response.status == 101 {
        let pinger = response.value("Upgrade")?.lowercased() == "websocket" ? WebSocketPinger(upstream) : nil
        markActiveUpstreamUpgraded(upstream, pinger: pinger)
        watchdog.unwatchUpstream(upstream)
        watchdog.stop()
        client.onActivity = nil
        await Self.pipe(client, upstream, pinger: pinger)
        unregisterActiveUpstream(upstream)
        return false
      }
      try await Self.copyBody(framing, from: upstream, to: client)
    } catch {
      unregisterActiveUpstream(upstream)
      upstream.close()
      throw error
    }
    watchdog.unwatchUpstream(upstream)
    unregisterActiveUpstream(upstream)
    if framing != .untilClose && !response.closesConnection {
      release(upstream)
    } else {
      upstream.close()
    }
    return framing != .untilClose && !request.closesConnection
  }

  /// A pooled connection the host has since closed fails before any response byte arrives. A
  /// request without a body is safe to send again on a fresh connection.
  private func send(
    _ head: HttpHead,
    framing: Framing,
    client: Wire,
    watchdog: IdleWatchdog
  ) async throws -> (Wire, HttpHead) {
    var allowReuse = true
    while true {
      let pooled = allowReuse ? takeIdle() : nil
      let upstream: Wire
      if let pooled {
        upstream = pooled
      } else {
        upstream = try await Wire.openTls(
          host: host,
          port: port,
          timeout: upstreamConnectTimeoutSeconds,
          viabilityGrace: viabilityGrace,
          queue: queue
        )
        upstream.setBetterPathHandler { [weak self, weak upstream] in
          guard let self, let upstream else { return }
          self.handleBetterPath(for: upstream)
        }
      }
      registerActiveUpstream(upstream)
      watchdog.watchUpstream(upstream)
      do {
        try await upstream.write(head.bytes)
        try await Self.copyBody(framing, from: client, to: upstream)
        return (upstream, try await Self.finalResponseHead(upstream, client))
      } catch {
        watchdog.unwatchUpstream(upstream)
        unregisterActiveUpstream(upstream)
        upstream.close()
        guard pooled != nil, framing == .none, ["GET", "HEAD"].contains(head.method) else { throw error }
        allowReuse = false
      }
    }
  }

  /// Interim responses other than 101 go straight to the client.
  private static func finalResponseHead(_ upstream: Wire, _ client: Wire) async throws -> HttpHead {
    while true {
      guard let bytes = try await upstream.readHead() else { throw ForwarderError.truncated }
      guard let head = HttpHead(bytes), let status = head.status else { throw ForwarderError.malformed }
      if (100..<200).contains(status) && status != 101 {
        try await client.write(bytes)
        continue
      }
      return head
    }
  }

  private func registerActiveUpstream(_ wire: Wire) {
    lock.withLock { activeUpstreams[ObjectIdentifier(wire)] = ActiveUpstream(wire: wire, upgraded: false) }
  }

  private func markActiveUpstreamUpgraded(_ wire: Wire, pinger: WebSocketPinger?) {
    let shouldClose = lock.withLock { () -> Bool in
      let key = ObjectIdentifier(wire)
      guard var entry = activeUpstreams[key] else { return false }
      entry.upgraded = true
      entry.pinger = pinger
      activeUpstreams[key] = entry
      return wire.shouldNotReuse
    }
    if shouldClose { wire.close() }
  }

  private func unregisterActiveUpstream(_ wire: Wire) {
    lock.withLock { _ = activeUpstreams.removeValue(forKey: ObjectIdentifier(wire)) }
  }

  /// A better path (e.g. Wi-Fi joining while on cellular) says nothing about whether this socket
  /// still works, and the new interface may be weak. Idle sockets close, so new requests take the
  /// better path. Active sockets only stop being reused (`Wire` marks them) and keep working.
  private func handleBetterPath(for wire: Wire) {
    let shouldClose = lock.withLock { () -> Bool in
      guard let index = idle.firstIndex(where: { $0.wire === wire }) else { return false }
      idle.remove(at: index)
      return true
    }
    if shouldClose { wire.close() }
  }

  private func takeIdle() -> Wire? {
    var stale: [Wire] = []
    let candidate: Wire? = lock.withLock {
      let now = Date()
      while let last = idle.last {
        idle.removeLast()
        if now.timeIntervalSince(last.since) < upstreamIdleSeconds,
           !last.wire.shouldNotReuse,
           !last.wire.isClosed,
           last.wire.pin == HostKeyPins.shared.pin(host: host, port: port) { return last.wire }
        stale.append(last.wire)
      }
      return nil
    }
    for wire in stale { wire.close() }
    return candidate
  }

  private func release(_ wire: Wire) {
    let kept = lock.withLock {
      guard !stopped, !wire.shouldNotReuse, !wire.isClosed, idle.count < maxIdleUpstreams else {
        return false
      }
      idle.append((wire, Date()))
      return true
    }
    if !kept { wire.close() }
  }

  // MARK: Rewriting

  private var localOrigin: String { "http://127.0.0.1:\(lock.withLock { boundPort } ?? 0)" }

  /// The token leaves the path, and the host sees its own name in Host, Origin and Referer, so
  /// its origin checks pass for pages loaded through here.
  func rewriteRequest(_ request: HttpHead) -> HttpHead? {
    guard let (method, target, version) = request.requestLine,
          method != "CONNECT",
          let path = Self.strip(token: token, from: target),
          !path.hasPrefix("//"), !path.contains("\\") else { return nil }
    var head = request
    head.startLine = "\(method) \(path) \(version)"
    head.set("Host", authority)
    let local = localOrigin
    if head.value("Origin") == local { head.set("Origin", upstreamOrigin) }
    if let referer = head.value("Referer") {
      let tokenBase = "\(local)/\(token)"
      if referer.hasPrefix(tokenBase) {
        head.set("Referer", upstreamOrigin + referer.dropFirst(tokenBase.count))
      } else if referer.hasPrefix(local + "/") {
        head.set("Referer", upstreamOrigin + referer.dropFirst(local.count))
      }
    }
    if request.expectsContinue { head.remove("Expect") }
    return head
  }

  func rewriteResponse(_ response: HttpHead, target: String) -> HttpHead {
    var head = response
    let local = localOrigin
    if let location = head.value("Location") {
      // Native clients can follow redirects without calling back into JavaScript.
      head.remove("Location")
      if let base = URL(string: upstreamOrigin + target),
         let resolved = URL(string: location, relativeTo: base)?.absoluteURL,
         resolved.scheme == "https", resolved.host?.lowercased() == host,
         (resolved.port ?? 443) == port, resolved.user == nil, resolved.password == nil,
         let parts = URLComponents(url: resolved, resolvingAgainstBaseURL: true) {
        let path = parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath
        let query = parts.percentEncodedQuery.map { "?" + $0 } ?? ""
        let fragment = parts.percentEncodedFragment.map { "#" + $0 } ?? ""
        head.set("Location", "\(local)/\(token)\(path)\(query)\(fragment)")
      }
    }
    if head.value("Access-Control-Allow-Origin") == upstreamOrigin {
      head.set("Access-Control-Allow-Origin", local)
    }
    head.set("Referrer-Policy", "no-referrer")
    return head
  }

  /// The path after `/<token>`, or nil when the target does not start with it.
  static func strip(token: String, from target: String) -> String? {
    let prefix = "/" + token
    guard target.hasPrefix(prefix) else { return nil }
    let rest = target.dropFirst(prefix.count)
    if rest.isEmpty { return "/" }
    if rest.hasPrefix("/") { return String(rest) }
    if rest.hasPrefix("?") { return "/" + rest }
    return nil
  }

  private static func response(_ status: String, body: String = "") -> [UInt8] {
    Array("HTTP/1.1 \(status)\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8)
  }

  // MARK: Bodies

  static func copyBody(_ framing: Framing, from source: Wire, to sink: Wire) async throws {
    switch framing {
    case .none:
      return
    case .length(let length):
      try await copy(length, from: source, to: sink)
    case .chunked:
      while true {
        let line = try await source.readLine()
        try await sink.write(line)
        guard let size = chunkSize(line) else { throw ForwarderError.malformed }
        if size == 0 {
          while true {
            let trailer = try await source.readLine()
            try await sink.write(trailer)
            if trailer == crlf { return }
          }
        }
        try await copy(size + crlf.count, from: source, to: sink)
      }
    case .untilClose:
      while let bytes = try await source.readSome(max: readChunkBytes) {
        try await sink.write(bytes)
      }
    }
  }

  private static func copy(_ length: Int, from source: Wire, to sink: Wire) async throws {
    var remaining = length
    while remaining > 0 {
      guard let bytes = try await source.readSome(max: min(remaining, readChunkBytes)) else {
        throw ForwarderError.truncated
      }
      try await sink.write(bytes)
      remaining -= bytes.count
    }
  }

  static func chunkSize(_ line: [UInt8]) -> Int? {
    let digits = line.prefix { $0 != 59 && $0 != 13 }.drop { $0 == 32 }.prefix { $0 != 32 }
    let hex = Set("0123456789abcdefABCDEF".utf8)
    guard !digits.isEmpty, digits.count <= 15, digits.allSatisfy({ hex.contains($0) }) else { return nil }
    return Int(String(decoding: digits, as: UTF8.self), radix: 16)
  }

  /// After a 101 both sides speak another protocol; bytes flow until either side closes. A
  /// WebSocket pipe sends client bytes through `pinger`, so a ping can go between two frames.
  private static func pipe(_ client: Wire, _ upstream: Wire, pinger: WebSocketPinger?) async {
    let toUpstream: ([UInt8]) async throws -> Void = { bytes in
      if let pinger { try await pinger.forward(bytes) } else { try await upstream.write(bytes) }
    }
    do {
      let fromClient = client.takeBuffered()
      if !fromClient.isEmpty { try await toUpstream(fromClient) }
      let fromUpstream = upstream.takeBuffered()
      if !fromUpstream.isEmpty { try await client.write(fromUpstream) }
    } catch {
      upstream.close()
      return
    }
    await withTaskGroup(of: Void.self) { group in
      group.addTask { await pump(from: client, to: toUpstream) }
      group.addTask { await pump(from: upstream, to: client.write) }
      await group.next()
      client.close()
      upstream.close()
    }
  }

  private static func pump(from source: Wire, to sink: ([UInt8]) async throws -> Void) async {
    while let bytes = try? await source.readSome(max: readChunkBytes) {
      guard (try? await sink(bytes)) != nil else { return }
    }
  }
}

/// Sends the client's WebSocket bytes to the host and tracks where each client frame ends, so a
/// forwarder ping never lands inside a frame. Client frames are masked (RFC 6455 §5.2). The host's
/// pong reaches the client as an unsolicited pong, which RFC 6455 §5.5.3 tells it to ignore.
final class WebSocketPinger {
  private let upstream: Wire
  private let lock = NSLock()
  private var tracker = WebSocketFrameTracker()
  private var pingPending = false

  init(_ upstream: Wire) {
    self.upstream = upstream
  }

  func forward(_ bytes: [UInt8]) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      // Queue the bytes and any due ping under one lock, so they reach the socket in this order.
      lock.withLock {
        tracker.consume(bytes)
        upstream.enqueue(bytes) { error in
          if let error { continuation.resume(throwing: error) } else { continuation.resume() }
        }
        sendPingAtFrameBoundary()
      }
    }
  }

  /// Sends one ping now, or after the client frame in progress ends.
  func requestPing() {
    lock.withLock {
      pingPending = true
      sendPingAtFrameBoundary()
    }
  }

  private func sendPingAtFrameBoundary() {
    guard pingPending, tracker.atFrameBoundary else { return }
    pingPending = false
    upstream.enqueue(WebSocketFrameTracker.maskedPing()) { _ in }
  }
}

/// Follows WebSocket frame headers and payload lengths across arbitrary chunk splits.
struct WebSocketFrameTracker {
  private var header: [UInt8] = []
  private var remainingPayload: UInt64 = 0

  var atFrameBoundary: Bool { header.isEmpty && remainingPayload == 0 }

  mutating func consume(_ bytes: [UInt8]) {
    var index = 0
    while index < bytes.count {
      if remainingPayload > 0 {
        let skipped = min(UInt64(bytes.count - index), remainingPayload)
        index += Int(skipped)
        remainingPayload -= skipped
        continue
      }
      header.append(bytes[index])
      index += 1
      if let length = Self.headerLength(header), header.count == length {
        remainingPayload = Self.payloadLength(header)
        header = []
      }
    }
  }

  /// Bytes of extended payload length that follow the second header byte.
  private static func extendedLengthBytes(_ second: UInt8) -> Int {
    switch second & 0x7f {
    case 126: 2
    case 127: 8
    default: 0
    }
  }

  /// Header bytes in total, once the first two bytes are known.
  private static func headerLength(_ header: [UInt8]) -> Int? {
    guard header.count >= 2 else { return nil }
    let mask = header[1] & 0x80 != 0 ? 4 : 0
    return 2 + extendedLengthBytes(header[1]) + mask
  }

  private static func payloadLength(_ header: [UInt8]) -> UInt64 {
    let extended = extendedLengthBytes(header[1])
    guard extended > 0 else { return UInt64(header[1] & 0x7f) }
    return header[2..<(2 + extended)].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
  }

  /// A final ping frame with an empty payload, masked as a client frame must be.
  static func maskedPing() -> [UInt8] {
    [0x89, 0x80] + (0..<4).map { _ in UInt8.random(in: 0...255) }
  }
}

enum Framing: Equatable {
  case none
  case length(Int)
  case chunked
  case untilClose
}

/// An HTTP/1.1 head. Field bytes are kept as Latin-1 so every byte survives the round trip.
struct HttpHead {
  var startLine: String
  private(set) var fields: [(name: String, value: String)]

  init?(_ bytes: [UInt8]) {
    guard let text = String(bytes: bytes, encoding: .isoLatin1) else { return nil }
    var lines = text.components(separatedBy: "\r\n")
    while lines.last == "" { lines.removeLast() }
    guard let first = lines.first, !first.isEmpty else { return nil }
    startLine = first
    fields = []
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { return nil }
      let name = String(line[..<colon])
      let value = line[line.index(after: colon)...]
      guard !name.isEmpty, name.utf8.allSatisfy({ $0 > 32 && $0 < 127 }),
            value.unicodeScalars.allSatisfy({ $0 == "\t" || ($0.value >= 32 && $0.value != 127) }) else {
        return nil
      }
      fields.append((name, value.trimmingCharacters(in: .whitespaces)))
    }
  }

  var bytes: [UInt8] {
    var text = startLine + "\r\n"
    for field in fields { text += "\(field.name): \(field.value)\r\n" }
    text += "\r\n"
    return Array(text.data(using: .isoLatin1) ?? Data())
  }

  var requestLine: (String, String, String)? {
    let parts = startLine.split(separator: " ", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[2] == "HTTP/1.0" || parts[2] == "HTTP/1.1" else { return nil }
    return (String(parts[0]), String(parts[1]), String(parts[2]))
  }

  var method: String { requestLine?.0 ?? "" }

  var status: Int? {
    let parts = startLine.split(separator: " ", maxSplits: 2)
    guard parts.count >= 2, parts[0].hasPrefix("HTTP/1.") else { return nil }
    return Int(parts[1])
  }

  func value(_ name: String) -> String? {
    fields.first { $0.name.caseInsensitiveCompare(name) == .orderedSame }?.value
  }

  private func tokens(_ name: String) -> [String] {
    fields.filter { $0.name.caseInsensitiveCompare(name) == .orderedSame }
      .flatMap { $0.value.split(separator: ",") }
      .map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
  }

  mutating func set(_ name: String, _ value: String) {
    remove(name)
    fields.append((name, value))
  }

  mutating func remove(_ name: String) {
    fields.removeAll { $0.name.caseInsensitiveCompare(name) == .orderedSame }
  }

  var expectsContinue: Bool { tokens("Expect").contains("100-continue") }

  var closesConnection: Bool {
    tokens("Connection").contains("close") || startLine.hasSuffix("HTTP/1.0") || startLine.hasPrefix("HTTP/1.0")
  }

  func requestFraming() throws -> Framing {
    let encodings = tokens("Transfer-Encoding")
    let lengths = fields.filter { $0.name.caseInsensitiveCompare("Content-Length") == .orderedSame }
    if !encodings.isEmpty {
      guard encodings == ["chunked"], lengths.isEmpty else { throw ForwarderError.malformed }
      return .chunked
    }
    guard let length = lengths.first?.value else { return .none }
    guard lengths.count == 1, !length.isEmpty,
          length.utf8.allSatisfy({ (48...57).contains($0) }),
          let count = Int(length) else { throw ForwarderError.malformed }
    return count == 0 ? .none : .length(count)
  }

  func responseFraming(requestMethod: String) -> Framing {
    guard let status else { return .untilClose }
    if requestMethod == "HEAD" || (100..<200).contains(status) || status == 204 || status == 304 { return .none }
    if tokens("Transfer-Encoding").last == "chunked" { return .chunked }
    if !tokens("Transfer-Encoding").isEmpty { return .untilClose }
    guard let length = value("Content-Length").flatMap(Int.init), length >= 0 else { return .untilClose }
    return length == 0 ? .none : .length(length)
  }
}

/// Buffered async reads and writes over one NWConnection.
final class Wire {
  private let connection: NWConnection
  let pin: String?
  private let lock = NSLock()
  private var _onActivity: (() -> Void)?
  private var _shouldNotReuse = false
  private var _closed = false
  private var betterPathSeen = false
  private var onBetterPathHandler: (() -> Void)?
  private var viabilityTimer: DispatchSourceTimer?
  private var _receivedChunks = 0
  private var _interfaceName: String?
  private var buffer: [UInt8] = []
  private var ended = false

  var onActivity: (() -> Void)? {
    get { lock.withLock { _onActivity } }
    set { lock.withLock { _onActivity = newValue } }
  }

  var shouldNotReuse: Bool { lock.withLock { _shouldNotReuse } }
  var isClosed: Bool { lock.withLock { _closed } }
  /// Counts non-empty reads, so a path probe can tell whether the host answered.
  var receivedChunks: Int { lock.withLock { _receivedChunks } }
  /// The interface the connection took when it became ready. TCP never moves to another one.
  var interfaceName: String? { lock.withLock { _interfaceName } }

  init(_ connection: NWConnection, pin: String? = nil) {
    self.connection = connection
    self.pin = pin
  }

  func markShouldNotReuse() {
    lock.withLock { _shouldNotReuse = true }
  }

  func setBetterPathHandler(_ handler: (() -> Void)?) {
    let invokeNow = lock.withLock { () -> Bool in
      onBetterPathHandler = handler
      return betterPathSeen && !_closed && handler != nil
    }
    if invokeNow { handler?() }
  }

  private func handleBetterPathAvailable() {
    let handler = lock.withLock { () -> (() -> Void)? in
      _shouldNotReuse = true
      betterPathSeen = true
      return _closed ? nil : onBetterPathHandler
    }
    handler?()
  }

  private func handleViabilityChange(_ isViable: Bool, grace: TimeInterval, queue: DispatchQueue) {
    if isViable {
      let existing = lock.withLock { () -> DispatchSourceTimer? in
        defer { viabilityTimer = nil }
        return viabilityTimer
      }
      existing?.cancel()
      return
    }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + grace)
    timer.setEventHandler { [weak self] in
      self?.close()
    }
    let previous: DispatchSourceTimer? = lock.withLock {
      guard !_closed else { return timer }
      let old = viabilityTimer
      viabilityTimer = timer
      return old
    }
    previous?.cancel()
    if previous !== timer { timer.resume() }
  }

  /// Opens TLS to a pinned origin. The handshake succeeds only when the leaf's key matches the pin.
  static func openTls(
    host: String,
    port: Int,
    timeout: Int,
    viabilityGrace: TimeInterval = viabilityGraceSeconds,
    queue: DispatchQueue
  ) async throws -> Wire {
    let tls = NWProtocolTLS.Options()
    let verdicts = VerdictBox()
    sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { _, trust, complete in
      let pin = HostKeyPins.leafPin(sec_trust_copy_ref(trust).takeRetainedValue())
      let verdict = HostKeyPins.shared.verdict(host: host, port: port, leafPin: pin)
      if verdict == .accepted { verdicts.pin = pin }
      verdicts.refused = verdict == .refused
      complete(verdict == .accepted)
    }, queue)
    let tcp = NWProtocolTCP.Options()
    tcp.connectionTimeout = timeout
    tcp.noDelay = true
    tcp.enableKeepalive = true
    tcp.keepaliveIdle = upstreamKeepaliveIdleSeconds
    tcp.keepaliveInterval = upstreamKeepaliveIntervalSeconds
    tcp.keepaliveCount = upstreamKeepaliveCount
    guard let endpointPort = NWEndpoint.Port(rawValue: UInt16(port)) else { throw ForwarderError.connectFailed }
    let connection = NWConnection(
      host: NWEndpoint.Host(host), port: endpointPort, using: NWParameters(tls: tls, tcp: tcp)
    )
    let ready: Bool = await withCheckedContinuation { continuation in
      let settled = Once()
      connection.stateUpdateHandler = { state in
        switch state {
        case .ready:
          if settled.claim() { continuation.resume(returning: true) }
        // Network.framework reports a refused handshake as waiting and would retry it.
        case .failed, .waiting, .cancelled:
          if settled.claim() { continuation.resume(returning: false) }
        default:
          break
        }
      }
      connection.start(queue: queue)
    }
    guard ready else {
      connection.cancel()
      throw verdicts.refused ? ForwarderError.hostKeyMismatch : ForwarderError.connectFailed
    }
    guard verdicts.pin != nil else {
      connection.cancel()
      throw ForwarderError.hostKeyMismatch
    }
    let wire = Wire(connection, pin: verdicts.pin)
    wire.lock.withLock { wire._interfaceName = connection.currentPath?.availableInterfaces.first?.name }
    connection.stateUpdateHandler = { [weak wire] state in
      switch state {
      case .failed, .cancelled:
        wire?.close()
      default:
        break
      }
    }
    connection.viabilityUpdateHandler = { [weak wire] isViable in
      wire?.handleViabilityChange(isViable, grace: viabilityGrace, queue: queue)
    }
    connection.betterPathUpdateHandler = { [weak wire] betterPathAvailable in
      if betterPathAvailable { wire?.handleBetterPathAvailable() }
    }
    return wire
  }

  func close() {
    let (shouldCancel, timer) = lock.withLock { () -> (Bool, DispatchSourceTimer?) in
      if _closed { return (false, nil) }
      _closed = true
      onBetterPathHandler = nil
      let existing = viabilityTimer
      viabilityTimer = nil
      return (true, existing)
    }
    timer?.cancel()
    if shouldCancel { connection.cancel() }
  }

  /// Bytes read past the last parsed head, handed over when the connection changes protocol.
  func takeBuffered() -> [UInt8] {
    defer { buffer = [] }
    return buffer
  }

  /// Nil when the peer closed before sending anything.
  func readHead() async throws -> [UInt8]? {
    var searchFrom = 0
    while true {
      if let end = Self.find([13, 10, 13, 10], in: buffer, from: searchFrom) {
        let head = Array(buffer[..<(end + 4)])
        buffer.removeFirst(end + 4)
        return head
      }
      guard buffer.count <= maxHeadBytes else { throw ForwarderError.malformed }
      searchFrom = max(0, buffer.count - 3)
      guard try await receive() else {
        if buffer.isEmpty { return nil }
        throw ForwarderError.truncated
      }
    }
  }

  func readLine() async throws -> [UInt8] {
    var searchFrom = 0
    while true {
      if let end = Self.find(crlf, in: buffer, from: searchFrom) {
        let line = Array(buffer[..<(end + 2)])
        buffer.removeFirst(end + 2)
        return line
      }
      guard buffer.count <= maxLineBytes else { throw ForwarderError.malformed }
      searchFrom = max(0, buffer.count - 1)
      guard try await receive() else { throw ForwarderError.truncated }
    }
  }

  /// Up to `max` bytes, or nil once the peer closed.
  func readSome(max: Int) async throws -> [UInt8]? {
    if buffer.isEmpty {
      guard try await receive() else { return nil }
    }
    let count = min(max, buffer.count)
    let bytes = Array(buffer[..<count])
    buffer.removeFirst(count)
    return bytes
  }

  func write(_ bytes: [UInt8]) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      enqueue(bytes) { error in
        if let error { continuation.resume(throwing: error) } else { continuation.resume() }
      }
    }
  }

  /// Queues bytes on the connection before it returns; sends keep the order of these calls.
  func enqueue(_ bytes: [UInt8], completion: @escaping (Error?) -> Void) {
    let activity = onActivity
    connection.send(content: Data(bytes), completion: .contentProcessed { error in
      if error == nil { activity?() }
      completion(error)
    })
  }

  /// Appends what arrives. False once the peer has closed and nothing more came.
  private func receive() async throws -> Bool {
    guard !ended else { return false }
    let (data, complete) = try await withCheckedThrowingContinuation {
      (continuation: CheckedContinuation<(Data?, Bool), Error>) in
      connection.receive(minimumIncompleteLength: 1, maximumLength: readChunkBytes) { data, _, complete, error in
        if let error { continuation.resume(throwing: error) } else { continuation.resume(returning: (data, complete)) }
      }
    }
    if complete { ended = true }
    guard let data, !data.isEmpty else { return !complete }
    lock.withLock { _receivedChunks += 1 }
    buffer.append(contentsOf: data)
    onActivity?()
    return true
  }

  private static func find(_ needle: [UInt8], in haystack: [UInt8], from start: Int) -> Int? {
    guard haystack.count >= needle.count else { return nil }
    var index = start
    while index <= haystack.count - needle.count {
      if haystack[index..<(index + needle.count)].elementsEqual(needle) { return index }
      index += 1
    }
    return nil
  }
}

private final class VerdictBox {
  var refused = false
  var pin: String?
}

/// Lets exactly one state callback settle a continuation. Callbacks run on one serial queue.
private final class Once {
  private var claimed = false

  func claim() -> Bool {
    defer { claimed = true }
    return !claimed
  }
}
