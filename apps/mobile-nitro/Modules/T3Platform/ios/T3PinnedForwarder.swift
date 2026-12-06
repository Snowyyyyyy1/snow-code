// Kept in step with apps/mobile/modules/t3-host-key/ios/T3PinnedForwarder.swift.
import Foundation
import Network

private let maxHeadBytes = 64 * 1024
private let maxLineBytes = 8 * 1024
private let readChunkBytes = 64 * 1024
private let maxClients = 64
private let maxIdleUpstreams = 6
// The host keeps idle sockets for 95 s; a reused one the relay dropped is retried once.
private let upstreamIdleSeconds: TimeInterval = 60
private let upstreamConnectTimeoutSeconds = 15
private let requestHeadTimeoutSeconds: TimeInterval = 10
private let transferIdleTimeoutSeconds: TimeInterval = 30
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

  private let requestHeadTimeout: TimeInterval
  private let transferIdleTimeout: TimeInterval

  init(
    host: String,
    port: Int,
    token: String,
    requestHeadTimeout: TimeInterval = requestHeadTimeoutSeconds,
    transferIdleTimeout: TimeInterval = transferIdleTimeoutSeconds
  ) {
    self.host = host
    self.port = port
    self.token = token
    self.requestHeadTimeout = requestHeadTimeout
    self.transferIdleTimeout = transferIdleTimeout
  }

  private var upstreamOrigin: String { "https://\(authority)" }
  private var authority: String {
    let name = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    return port == 443 ? name : "\(name):\(port)"
  }

  /// Starts the listener, or restarts it on the same port after iOS tore it down in the
  /// background: URLs handed out earlier name that port.
  func ensureListening() async throws -> UInt16 {
    let task: Task<UInt16, Error> = lock.withLock {
      if let listening { return listening }
      let task = Task { try await self.listen() }
      listening = task
      return task
    }
    do {
      return try await task.value
    } catch {
      lock.withLock { if listening == task { listening = nil } }
      throw error
    }
  }

  /// The port of a live listener, or nil when it is down or still starting.
  func listeningPort() -> UInt16? {
    lock.withLock { listener != nil ? boundPort : nil }
  }

  func stop() {
    let (listener, idle) = lock.withLock {
      defer {
        self.listener = nil
        self.listening = nil
        self.idle = []
      }
      return (self.listener, self.idle)
    }
    listener?.cancel()
    for entry in idle { entry.wire.close() }
  }

  private func listen() async throws -> UInt16 {
    let tcp = NWProtocolTCP.Options()
    tcp.enableKeepalive = true
    let parameters = NWParameters(tls: nil, tcp: tcp)
    let requested = lock.withLock { boundPort }.flatMap(NWEndpoint.Port.init(rawValue:)) ?? .any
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
    let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
      let started = Once()
      listener.stateUpdateHandler = { [weak self, weak listener] state in
        switch state {
        case .ready:
          if started.claim() { continuation.resume(returning: listener?.port?.rawValue ?? 0) }
        case .failed, .cancelled:
          if started.claim() {
            continuation.resume(throwing: ForwarderError.connectFailed)
          } else if let self, let listener {
            self.dropped(listener)
          }
        default:
          break
        }
      }
      listener.start(queue: queue)
    }
    lock.withLock { boundPort = port }
    return port
  }

  /// The next `ensureListening` binds the same port again.
  private func dropped(_ failed: NWListener) {
    lock.withLock {
      guard listener === failed else { return }
      listener = nil
      listening = nil
    }
    failed.cancel()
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
        watchdog.unwatchUpstream(upstream)
        watchdog.stop()
        client.onActivity = nil
        await Self.pipe(client, upstream)
        return false
      }
      try await Self.copyBody(framing, from: upstream, to: client)
    } catch {
      upstream.close()
      throw error
    }
    watchdog.unwatchUpstream(upstream)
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
        upstream = try await Wire.openTls(host: host, port: port, timeout: upstreamConnectTimeoutSeconds, queue: queue)
      }
      watchdog.watchUpstream(upstream)
      do {
        try await upstream.write(head.bytes)
        try await Self.copyBody(framing, from: client, to: upstream)
        return (upstream, try await Self.finalResponseHead(upstream, client))
      } catch {
        watchdog.unwatchUpstream(upstream)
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

  private func takeIdle() -> Wire? {
    lock.withLock {
      let now = Date()
      while let last = idle.last {
        idle.removeLast()
        if now.timeIntervalSince(last.since) < upstreamIdleSeconds,
           last.wire.pin == HostKeyPins.shared.pin(host: host, port: port) { return last.wire }
        last.wire.close()
      }
      return nil
    }
  }

  private func release(_ wire: Wire) {
    let kept = lock.withLock {
      guard idle.count < maxIdleUpstreams else { return false }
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

  /// After a 101 both sides speak another protocol; bytes flow until either side closes.
  private static func pipe(_ client: Wire, _ upstream: Wire) async {
    do {
      let fromClient = client.takeBuffered()
      if !fromClient.isEmpty { try await upstream.write(fromClient) }
      let fromUpstream = upstream.takeBuffered()
      if !fromUpstream.isEmpty { try await client.write(fromUpstream) }
    } catch {
      upstream.close()
      return
    }
    await withTaskGroup(of: Void.self) { group in
      group.addTask { await pump(from: client, to: upstream) }
      group.addTask { await pump(from: upstream, to: client) }
      await group.next()
      client.close()
      upstream.close()
    }
  }

  private static func pump(from source: Wire, to sink: Wire) async {
    while let bytes = try? await source.readSome(max: readChunkBytes) {
      guard (try? await sink.write(bytes)) != nil else { return }
    }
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
  var onActivity: (() -> Void)?
  private var buffer: [UInt8] = []
  private var ended = false

  init(_ connection: NWConnection, pin: String? = nil) {
    self.connection = connection
    self.pin = pin
  }

  /// Opens TLS to a pinned origin. The handshake succeeds only when the leaf's key matches the pin.
  static func openTls(host: String, port: Int, timeout: Int, queue: DispatchQueue) async throws -> Wire {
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
    tcp.enableKeepalive = true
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
    return Wire(connection, pin: verdicts.pin)
  }

  func close() {
    connection.cancel()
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
      connection.send(content: Data(bytes), completion: .contentProcessed { error in
        if let error { continuation.resume(throwing: error) } else {
          self.onActivity?()
          continuation.resume()
        }
      })
    }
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
