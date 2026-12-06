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

do {
  HostKeyPins.shared.trust(host: "127.0.0.1", port: pinnedPort, pin: pinnedPin)
  let forwarder = T3PinnedForwarder(host: "127.0.0.1", port: pinnedPort, token: "tok")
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

  // Network path switch flushes pooled idle upstreams and tears down active 101 pipes.
  let (warmStatus, _) = try await get("\(local)/tok/hello")
  check(warmStatus == 200, "warmed idle pool: \(warmStatus)")
  let wsForSwitch = session.webSocketTask(with: URL(string: "ws://127.0.0.1:\(try await forwarder.ensureListening())/tok/ws")!)
  wsForSwitch.resume()
  try await wsForSwitch.send(.string("before-switch"))
  if case .string(let echoed) = try await wsForSwitch.receive() {
    check(echoed == "before-switch", "WebSocket alive before network switch: \(echoed)")
  } else {
    check(false, "WebSocket alive before network switch")
  }
  forwarder.handleNetworkPathChange(interfaceChanged: true)
  var wsClosedOnSwitch = false
  do {
    _ = try await wsForSwitch.receive()
  } catch {
    wsClosedOnSwitch = true
  }
  check(wsClosedOnSwitch, "active WebSocket pipe closes immediately on interface switch")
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
  blocker.cancel()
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
