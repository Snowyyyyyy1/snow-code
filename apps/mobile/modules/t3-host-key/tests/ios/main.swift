import Foundation
import Network

var failures = 0
func check(_ passed: Bool, _ message: String, line: Int = #line) {
  if !passed {
    failures += 1
    FileHandle.standardError.write(Data("FAIL line \(line): \(message)\n".utf8))
  }
}

let environment = ProcessInfo.processInfo.environment
let fixtures = URL(fileURLWithPath: environment["FIXTURES"]!)
let pinnedPort = Int(environment["PINNED_PORT"]!.trimmingCharacters(in: .whitespacesAndNewlines))!
let impostorPort = Int(environment["IMPOSTOR_PORT"]!.trimmingCharacters(in: .whitespacesAndNewlines))!

// Computed with openssl over each fixture's SubjectPublicKeyInfo, the way the host computes it.
let pinnedPin = "sha256/j0vh-ZzYqGGtUvfmqYyNqOjVlEYQn_vyxlWuLDEsBvg"
let otherPin = "sha256/N_yLbNPlAYg6miALS9VSOj-ORhchPiHMKH2XqIr0LmQ"

func certificateDer(_ name: String) -> [UInt8] {
  let pem = try! String(contentsOf: fixtures.appendingPathComponent("\(name)-cert.pem"), encoding: .utf8)
  let body = pem.split(separator: "\n").filter { !$0.hasPrefix("-----") }.joined()
  return [UInt8](Data(base64Encoded: body)!)
}

func head(_ text: String) -> HttpHead {
  HttpHead(Array(text.utf8))!
}

// MARK: Pins

do {
  let pinned = certificateDer("pinned-host")
  check(HostKeyPins.pin(certificateDer: pinned) == pinnedPin, "pin of the pinned fixture")
  check(HostKeyPins.pin(certificateDer: certificateDer("other-host")) == otherPin, "pin of the other fixture")
  check(HostKeyPins.pin(certificateDer: Array(pinned.prefix(40))) == nil, "truncated certificate has no pin")
  check(HostKeyPins.pin(certificateDer: []) == nil, "empty certificate has no pin")
}

do {
  let pins = HostKeyPins()
  check(pins.verdict(host: "mini.example", port: 443, leafPin: otherPin) == .unpinned, "unpinned host")
  pins.trust(host: "Mini.Example", port: 443, pin: pinnedPin)
  check(pins.verdict(host: "mini.example", port: 443, leafPin: pinnedPin) == .accepted, "host name is case-insensitive")
  check(pins.verdict(host: "mini.example", port: 8443, leafPin: otherPin) == .unpinned, "pins are per port")
  check(pins.verdict(host: "mini.example", port: 443, leafPin: otherPin) == .refused, "another key is refused")
  check(pins.hasMismatch(host: "mini.example", port: 443), "a refusal is recorded")
  check(pins.verdict(host: "mini.example", port: 443, leafPin: pinnedPin) == .refused, "a mismatch latches")
  check(pins.verdict(host: "mini.example", port: 443, leafPin: nil) == .refused, "a missing leaf is refused")
  pins.trust(host: "mini.example", port: 443, pin: pinnedPin)
  check(!pins.hasMismatch(host: "mini.example", port: 443), "trusting again clears the latch")
  check(pins.verdict(host: "mini.example", port: 443, leafPin: pinnedPin) == .accepted, "accepted after re-trust")
  check(pins.isPinnedWebSocket(URL(string: "wss://mini.example/ws")!), "wss on the default port is pinned")
  check(!pins.isPinnedWebSocket(URL(string: "ws://mini.example/ws")!), "plain ws is never pinned")
}

// MARK: Rewriting

check(T3PinnedForwarder.strip(token: "tok", from: "/tok") == "/", "bare token")
check(T3PinnedForwarder.strip(token: "tok", from: "/tok/a/b?c") == "/a/b?c", "token then path")
check(T3PinnedForwarder.strip(token: "tok", from: "/tok?c") == "/?c", "token then query")
check(T3PinnedForwarder.strip(token: "tok", from: "/token/a") == nil, "token prefix of a longer segment")
check(T3PinnedForwarder.strip(token: "tok", from: "/a/tok") == nil, "token not first")
check(T3PinnedForwarder.strip(token: "tok", from: "http://127.0.0.1/tok/a") == nil, "absolute-form target")

do {
  let forwarder = T3PinnedForwarder(host: "mini.example", port: 8443, token: "tok")
  let local = "http://127.0.0.1:0"
  let rewritten = forwarder.rewriteRequest(head(
    "GET /tok/a?b HTTP/1.1\r\nHost: 127.0.0.1:0\r\nOrigin: \(local)\r\nReferer: \(local)/tok/page\r\nExpect: 100-continue\r\n\r\n"
  ))
  check(rewritten?.startLine == "GET /a?b HTTP/1.1", "token leaves the path")
  check(rewritten?.value("Host") == "mini.example:8443", "Host names the pinned origin")
  check(rewritten?.value("Origin") == "https://mini.example:8443", "Origin names the pinned origin")
  check(rewritten?.value("Referer") == "https://mini.example:8443/page", "Referer loses the token")
  check(rewritten?.value("Expect") == nil, "Expect is answered locally")
  let foreignOrigin = forwarder.rewriteRequest(head("GET /tok/ HTTP/1.1\r\nOrigin: https://evil.example\r\n\r\n"))
  check(foreignOrigin?.value("Origin") == "https://evil.example", "a foreign Origin passes through for the host to judge")
  for refused in [
    "GET /a HTTP/1.1", "GET /tokx HTTP/1.1", "CONNECT /tok HTTP/1.1", "GET /tok//evil.example/ HTTP/1.1",
    "GET /tok/a\\b HTTP/1.1", "GET /tok/a HTTP/2", "GET /tok/a",
  ] {
    check(forwarder.rewriteRequest(head(refused + "\r\n\r\n")) == nil, "refused: \(refused)")
  }

  func location(_ value: String, target: String = "/dir/page") -> String? {
    forwarder.rewriteResponse(head("HTTP/1.1 302 Found\r\nLocation: \(value)\r\n\r\n"), target: target).value("Location")
  }
  check(location("next") == "\(local)/tok/dir/next", "relative redirect stays behind the forwarder")
  check(location("/x?y#z") == "\(local)/tok/x?y#z", "absolute-path redirect keeps query and fragment")
  check(location("https://mini.example:8443/x") == "\(local)/tok/x", "same-origin absolute redirect")
  check(location("https://evil.example/x") == nil, "cross-origin redirect is dropped")
  check(location("https://mini.example/x") == nil, "another port is another origin")
  check(location("http://mini.example:8443/x") == nil, "a downgrade is dropped")
  check(location("https://user@mini.example:8443/x") == nil, "credentials in a redirect are dropped")
  let cors = forwarder.rewriteResponse(
    head("HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: https://mini.example:8443\r\nReferrer-Policy: unsafe-url\r\n\r\n"),
    target: "/"
  )
  check(cors.value("Access-Control-Allow-Origin") == local, "CORS names the local origin")
  check(cors.value("Referrer-Policy") == "no-referrer", "the token never leaks in a Referer")
}

// MARK: Framing

func requestFraming(_ fields: String) -> Framing? {
  try? head("POST /tok/ HTTP/1.1\r\n\(fields)\r\n").requestFraming()
}
check(requestFraming("") == Framing.none, "no body")
check(requestFraming("Content-Length: 5\r\n") == .length(5), "length")
check(requestFraming("Content-Length: 0\r\n") == Framing.none, "zero length")
check(requestFraming("Transfer-Encoding: chunked\r\n") == .chunked, "chunked")
check(requestFraming("Transfer-Encoding: chunked\r\nContent-Length: 5\r\n") == nil, "both framings are smuggling")
check(requestFraming("Content-Length: 5\r\nContent-Length: 5\r\n") == nil, "duplicate lengths")
check(requestFraming("Content-Length: +5\r\n") == nil, "signed length")
check(requestFraming("Transfer-Encoding: gzip, chunked\r\n") == nil, "unsupported coding")
check(HttpHead(Array("GET / HTTP/1.1\r\nBad Name: x\r\n\r\n".utf8)) == nil, "space in a field name")
check(HttpHead(Array("GET / HTTP/1.1\r\nName: a\u{0}b\r\n\r\n".utf8)) == nil, "control byte in a value")
check(HttpHead(Array("GET / HTTP/1.1\r\nno-colon\r\n\r\n".utf8)) == nil, "field without a colon")

check(head("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n").responseFraming(requestMethod: "HEAD") == Framing.none, "HEAD")
check(head("HTTP/1.1 204 No Content\r\n\r\n").responseFraming(requestMethod: "GET") == Framing.none, "204")
check(head("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n").responseFraming(requestMethod: "GET") == .chunked, "chunked response")
check(head("HTTP/1.1 200 OK\r\n\r\n").responseFraming(requestMethod: "GET") == .untilClose, "response without length")

check(T3PinnedForwarder.chunkSize(Array("1a\r\n".utf8)) == 26, "hex chunk size")
check(T3PinnedForwarder.chunkSize(Array("1A;name=value\r\n".utf8)) == 26, "chunk extension")
check(T3PinnedForwarder.chunkSize(Array("0x1\r\n".utf8)) == nil, "0x prefix")
check(T3PinnedForwarder.chunkSize(Array("-1\r\n".utf8)) == nil, "negative size")
check(T3PinnedForwarder.chunkSize(Array("\r\n".utf8)) == nil, "empty size")
check(T3PinnedForwarder.chunkSize(Array("1000000000000000\r\n".utf8)) == nil, "oversized size")

// MARK: Through a live forwarder

let session = URLSession(configuration: .ephemeral)

func get(_ url: String) async throws -> (Int, String) {
  let (data, response) = try await session.data(from: URL(string: url)!)
  return ((response as! HTTPURLResponse).statusCode, String(decoding: data, as: UTF8.self))
}

func openSocket(_ forwarder: T3PinnedForwarder, path: String) async throws -> URLSessionWebSocketTask {
  let port = try await forwarder.ensureListening()
  let socket = session.webSocketTask(with: URL(string: "ws://127.0.0.1:\(port)/tok/\(path)")!)
  socket.resume()
  // A first send waits for the upgrade, so the pipe is registered once it returns.
  try await socket.send(.data(Data()))
  try await Task.sleep(nanoseconds: 100_000_000)
  return socket
}

func echo(_ socket: URLSessionWebSocketTask, _ text: String) async throws -> String? {
  try await socket.send(.string(text))
  while true {
    if case .string(let echoed) = try await socket.receive(), echoed != "" { return echoed }
  }
}

/// Settles a continuation once, from whichever task gets there first.
final class FirstAnswer: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Bool, Never>?

  init(_ continuation: CheckedContinuation<Bool, Never>) {
    self.continuation = continuation
  }

  func settle(_ value: Bool) {
    lock.withLock { () -> CheckedContinuation<Bool, Never>? in
      defer { continuation = nil }
      return continuation
    }?.resume(returning: value)
  }
}

/// Whether the socket fails within `seconds`. `receive()` ignores task cancellation, so the
/// reader is left running instead of being awaited.
func closes(_ socket: URLSessionWebSocketTask, within seconds: Double) async -> Bool {
  await withCheckedContinuation { continuation in
    let answer = FirstAnswer(continuation)
    Task {
      do {
        while true {
          if case .string(let text) = try await socket.receive(), text != "" { return answer.settle(false) }
        }
      } catch {
        answer.settle(true)
      }
    }
    Task {
      try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
      answer.settle(false)
    }
  }
}

// MARK: Path changes

do {
  let path = NetworkPathSnapshot(interfaces: ["en0", "pdp_ip0"])
  check(UpstreamPathVerdict.afterPathChange(interface: "pdp_ip0", path: path) == .probe, "a socket whose interface stays is probed")
  check(UpstreamPathVerdict.afterPathChange(interface: "en1", path: path) == .close, "a socket whose interface left closes")
  check(UpstreamPathVerdict.afterPathChange(interface: nil, path: path) == .probe, "an unknown interface is probed")
  check(!UpstreamPathVerdict.probeExpired(answered: true, interface: "pdp_ip0", path: path), "an answer keeps the socket")
  check(UpstreamPathVerdict.probeExpired(answered: false, interface: "pdp_ip0", path: path), "silence off the preferred interface closes")
  check(!UpstreamPathVerdict.probeExpired(answered: false, interface: "en0", path: path), "silence on the preferred interface waits")
  check(!UpstreamPathVerdict.probeExpired(answered: false, interface: nil, path: path), "silence on an unknown interface waits")
}

do {
  func boundaries(_ frame: [UInt8], splitEvery size: Int) -> [Bool] {
    var tracker = WebSocketFrameTracker()
    return stride(from: 0, to: frame.count, by: size).map { start in
      tracker.consume(Array(frame[start..<min(frame.count, start + size)]))
      return tracker.atFrameBoundary
    }
  }
  let mask: [UInt8] = [1, 2, 3, 4]
  let small = [0x81, 0x85] + mask + Array(repeating: 0x61, count: 5)
  check(boundaries(small, splitEvery: 1) == Array(repeating: false, count: 10) + [true], "a small frame ends after its payload")
  let medium = [0x82, 0xfe, 0x01, 0x00] + mask + Array(repeating: 0, count: 256)
  check(boundaries(medium, splitEvery: 7).last == true, "a 16-bit length frame ends after 256 bytes")
  check(boundaries(medium + small, splitEvery: 264) == [true, true], "two frames in two chunks")
  check(boundaries(medium + small, splitEvery: 270) == [false, true], "a chunk that ends inside the second header")
  let large = [0x82, 0xff, 0, 0, 0, 0, 0, 1, 0, 0] + mask + Array(repeating: 0, count: 65_536)
  check(boundaries(large, splitEvery: 4_096).last == true, "a 64-bit length frame ends after its payload")
  check(boundaries(Array(large.prefix(20)), splitEvery: 20) == [false], "a partial payload is not a boundary")
  check(WebSocketFrameTracker.maskedPing().prefix(2) == [0x89, 0x80], "the ping is final, masked and empty")
}

do {
  HostKeyPins.shared.trust(host: "127.0.0.1", port: pinnedPort, pin: pinnedPin)
  let forwarder = T3PinnedForwarder(host: "127.0.0.1", port: pinnedPort, token: "tok", pathProbeTimeout: 0.3)
  let local = "http://127.0.0.1:\(try await forwarder.ensureListening())"

  let (status, body) = try await get("\(local)/tok/hello")
  check(status == 200, "pinned origin answers: \(status)")
  check(body == "hello host=127.0.0.1:\(pinnedPort) referer=", "origin sees its own Host: \(body)")
  let (again, _) = try await get("\(local)/tok/hello")
  check(again == 200, "a reused upstream answers: \(again)")
  let (missingToken, _) = try await get("\(local)/hello")
  check(missingToken == 403, "a request without the token is refused: \(missingToken)")

  let socket = session.webSocketTask(with: URL(string: "ws://127.0.0.1:\(try await forwarder.ensureListening())/tok/ws")!)
  socket.resume()
  try await socket.send(.string("ping"))
  if case .string(let echoed) = try await socket.receive() {
    check(echoed == "ping", "WebSocket echo: \(echoed)")
  } else {
    check(false, "WebSocket echo is text")
  }
  socket.cancel(with: .normalClosure, reason: nil)

  // A network path change keeps working pipes. It closes a pipe only when its interface left
  // the path, or when the host stays silent after a ping and the pipe is off the preferred
  // interface.
  let (warmStatus, _) = try await get("\(local)/tok/hello")
  check(warmStatus == 200, "warmed idle pool: \(warmStatus)")
  let echoSocket = try await openSocket(forwarder, path: "ws")
  check(try await echo(echoSocket, "before-switch") == "before-switch", "WebSocket alive before network switch")
  let interfaces = forwarder.upgradedUpstreamInterfacesForTesting()
  check(interfaces.count == 1 && interfaces.first! != nil, "the upgraded pipe knows its interface: \(interfaces)")
  let pipeInterface = (interfaces.first ?? nil) ?? "lo0"

  // An interface joins and becomes preferred, like Wi-Fi joining while on cellular.
  forwarder.handleNetworkPathChange(NetworkPathSnapshot(interfaces: ["en-test", pipeInterface]))
  try await Task.sleep(nanoseconds: 600_000_000)
  check(try await echo(echoSocket, "after-join") == "after-join", "a pipe that answers the ping survives a new interface")

  let silentOnPreferred = try await openSocket(forwarder, path: "ws-silent")
  forwarder.handleNetworkPathChange(NetworkPathSnapshot(interfaces: [pipeInterface, "en-test"]))
  check(!(await closes(silentOnPreferred, within: 0.8)), "a silent pipe on the preferred interface stays open")
  silentOnPreferred.cancel(with: .normalClosure, reason: nil)

  let silentOffPreferred = try await openSocket(forwarder, path: "ws-silent")
  forwarder.handleNetworkPathChange(NetworkPathSnapshot(interfaces: ["en-test", pipeInterface]))
  check(await closes(silentOffPreferred, within: 3), "a silent pipe off the preferred interface closes after the probe")

  // The pipe's interface leaves the path.
  forwarder.handleNetworkPathChange(NetworkPathSnapshot(interfaces: ["en-test"]))
  check(await closes(echoSocket, within: 1), "a pipe closes as soon as its interface leaves the path")
  let (afterSwitch, _) = try await get("\(local)/tok/hello")
  check(afterSwitch == 200, "fresh upstream answers after network switch: \(afterSwitch)")

  // Foreground recovery restarts a listener dropped by iOS and falls back to an ephemeral port if
  // the old port was reclaimed.
  let originalPort = try await forwarder.ensureListening()
  var portChangedTo: UInt16?
  forwarder.setPortChangedHandler { newPort in portChangedTo = newPort }
  forwarder.simulateListenerDropForTesting()
  try await Task.sleep(nanoseconds: 50_000_000)
  // Occupy originalPort with a competing listener so rebind must fall back to an ephemeral port.
  let blockerParams = NWParameters.tcp
  blockerParams.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: originalPort)!)
  let blocker = try NWListener(using: blockerParams)
  let blockerQueue = DispatchQueue(label: "com.t3tools.host-key.test-blocker")
  let blockerReady: Bool = await withCheckedContinuation { continuation in
    var resumed = false
    blocker.stateUpdateHandler = { state in
      guard !resumed else { return }
      switch state {
      case .ready:
        resumed = true
        continuation.resume(returning: true)
      case .failed, .cancelled:
        resumed = true
        continuation.resume(returning: false)
      default:
        break
      }
    }
    blocker.start(queue: blockerQueue)
  }
  forwarder.handleEnterForeground()
  let recoveredPort = try await forwarder.ensureListening()
  if blockerReady {
    check(recoveredPort != originalPort, "falls back to ephemeral port when old port is occupied")
    check(portChangedTo == recoveredPort, "notifies observer when port changes")
  }
  let (afterRecovery, _) = try await get("http://127.0.0.1:\(recoveredPort)/tok/hello")
  check(afterRecovery == 200, "recovered listener serves requests: \(afterRecovery)")
  check(!forwarder.isStartingForTesting(), "listening task clears after startup succeeds")
  blocker.cancel()

  // A live listener entering `.waiting` is dropped and rebuilt on foreground without calling ensureListening().
  forwarder.simulateListenerWaitingForTesting()
  check(forwarder.listeningPort() == nil, "waiting listener is dropped")
  forwarder.handleEnterForeground()
  var foregroundRecoveredPort: UInt16?
  for _ in 0..<40 {
    if let port = forwarder.listeningPort() {
      foregroundRecoveredPort = port
      break
    }
    try await Task.sleep(nanoseconds: 50_000_000)
  }
  check(foregroundRecoveredPort != nil, "foreground rebuilds listener after .waiting")
  if let port = foregroundRecoveredPort {
    let (statusAfterWaiting, _) = try await get("http://127.0.0.1:\(port)/tok/hello")
    check(statusAfterWaiting == 200, "foreground-recovered listener serves requests: \(statusAfterWaiting)")
  }

  // A network path change also rebuilds a listener that left `.ready`.
  forwarder.simulateListenerWaitingForTesting()
  check(forwarder.listeningPort() == nil, "waiting listener is dropped before path change")
  forwarder.handleNetworkPathChange(NetworkPathSnapshot(interfaces: ["en0"]))
  var pathRecoveredPort: UInt16?
  for _ in 0..<40 {
    if let port = forwarder.listeningPort() {
      pathRecoveredPort = port
      break
    }
    try await Task.sleep(nanoseconds: 50_000_000)
  }
  check(pathRecoveredPort != nil, "network path change rebuilds listener after .waiting")
  if let port = pathRecoveredPort {
    let (statusAfterPath, _) = try await get("http://127.0.0.1:\(port)/tok/hello")
    check(statusAfterPath == 200, "path-recovered listener serves requests: \(statusAfterPath)")
  }
  forwarder.stop()
}

do {
  // Startup `.waiting` and startup timeout both fail fast instead of hanging forever.
  let forwarder = T3PinnedForwarder(
    host: "127.0.0.1",
    port: pinnedPort,
    token: "tok",
    listenerStartTimeout: 0.2
  )
  let waitingListener = try NWListener(using: .tcp)
  let waitingStart = Date()
  let waitingTask = Task {
    do {
      _ = try await forwarder.awaitListenerStart(waitingListener, start: false)
      return false
    } catch ForwarderError.connectFailed {
      return true
    } catch {
      return false
    }
  }
  try await Task.sleep(nanoseconds: 20_000_000)
  waitingListener.stateUpdateHandler?(.waiting(.posix(.EADDRINUSE)))
  let waitingFailedFast = await waitingTask.value
  check(waitingFailedFast, "startup .waiting throws connectFailed")
  check(Date().timeIntervalSince(waitingStart) < 1.0, "startup .waiting returns immediately")

  let stalledListener = try NWListener(using: .tcp)
  let timeoutStart = Date()
  var timedOut = false
  do {
    _ = try await forwarder.awaitListenerStart(stalledListener, start: false)
  } catch ForwarderError.connectFailed {
    timedOut = true
  }
  let elapsed = Date().timeIntervalSince(timeoutStart)
  check(timedOut, "startup timeout throws connectFailed")
  check(elapsed < 1.5, "startup timeout fires promptly: \(elapsed)s")
  forwarder.stop()
}

do {
  // The impostor holds another key; the pin names the real host's key.
  HostKeyPins.shared.trust(host: "127.0.0.1", port: impostorPort, pin: pinnedPin)
  let forwarder = T3PinnedForwarder(host: "127.0.0.1", port: impostorPort, token: "tok")
  let local = "http://127.0.0.1:\(try await forwarder.ensureListening())"
  let (status, body) = try await get("\(local)/tok/hello")
  check(status == 502 && body == "host key mismatch", "impostor is refused: \(status) \(body)")
  check(HostKeyPins.shared.hasMismatch(host: "127.0.0.1", port: impostorPort), "mismatch is reported")
  let (latched, _) = try await get("\(local)/tok/hello")
  check(latched == 502, "later requests stay refused: \(latched)")
  forwarder.stop()
}

if failures > 0 {
  FileHandle.standardError.write(Data("\(failures) host key check(s) failed\n".utf8))
  exit(1)
}
print("host key iOS tests passed")
