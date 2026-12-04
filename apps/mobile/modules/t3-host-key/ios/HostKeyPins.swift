import CryptoKit
import Foundation
import Security

/// [INPUT]: TLS challenges and the paired keys.
/// [OUTPUT]: Per-origin pin verdicts and latched refusals.
/// [POS]: Shared iOS trust policy for RPC and the media forwarder.
/// [PROTOCOL]: Update this header on change, then check AGENTS.md
public final class HostKeyPins {
  public static let shared = HostKeyPins()

  public enum Verdict {
    case unpinned
    case accepted
    case refused
  }

  private let lock = NSLock()
  private var pins: [String: String] = [:]
  private var mismatched: Set<String> = []

  /// Replaces the pin for an origin. A new pin clears the mismatch seen under the old one.
  func trust(host: String, port: Int, pin: String) {
    let key = Self.key(host: host, port: port)
    lock.withLock {
      if pins[key] != pin { mismatched.remove(key) }
      pins[key] = pin
    }
  }

  func pin(host: String, port: Int) -> String? {
    lock.withLock { pins[Self.key(host: host, port: port)] }
  }

  /// True after a handshake with this origin showed another key than its pin.
  func hasMismatch(host: String, port: Int) -> Bool {
    lock.withLock { mismatched.contains(Self.key(host: host, port: port)) }
  }

  public func isPinnedWebSocket(_ url: URL) -> Bool {
    guard url.scheme == "wss", let host = url.host else { return false }
    return pin(host: host, port: url.port ?? 443) != nil
  }

  public func hasWebSocketMismatch(_ url: URL) -> Bool {
    guard url.scheme == "wss", let host = url.host else { return false }
    return hasMismatch(host: host, port: url.port ?? 443)
  }

  /// Answers a URLSession server trust challenge: a pinned host by its key alone, any other host
  /// by the system's validation.
  public func answer(
    _ challenge: URLAuthenticationChallenge
  ) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    let space = challenge.protectionSpace
    guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
          let trust = space.serverTrust else { return (.performDefaultHandling, nil) }
    switch verdict(host: space.host, port: space.port, trust: trust) {
    case .unpinned: return (.performDefaultHandling, nil)
    case .accepted: return (.useCredential, URLCredential(trust: trust))
    case .refused: return (.cancelAuthenticationChallenge, nil)
    }
  }

  /// Judges a server's certificate chain for `host:port` and records a refusal.
  public func verdict(host: String, port: Int, trust: SecTrust) -> Verdict {
    verdict(host: host, port: port, leafPin: Self.leafPin(trust))
  }

  func verdict(host: String, port: Int, leafPin: String?) -> Verdict {
    let key = Self.key(host: host, port: port)
    return lock.withLock {
      guard let expected = pins[key] else { return .unpinned }
      if mismatched.contains(key) { return .refused }
      if leafPin == expected { return .accepted }
      mismatched.insert(key)
      return .refused
    }
  }

  private static func key(host: String, port: Int) -> String {
    "\(host.lowercased()):\(port)"
  }

  static func leafPin(_ trust: SecTrust) -> String? {
    guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
          let leaf = chain.first else { return nil }
    return pin(certificateDer: [UInt8](SecCertificateCopyData(leaf) as Data))
  }

  /// `sha256/` plus unpadded base64url of SHA-256 over the certificate's DER SubjectPublicKeyInfo.
  static func pin(certificateDer: [UInt8]) -> String? {
    guard let spki = subjectPublicKeyInfo(certificateDer: certificateDer) else { return nil }
    let digest = Data(SHA256.hash(data: Data(spki))).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
    return "sha256/" + digest
  }

  /// The SubjectPublicKeyInfo element of a DER X.509 certificate, read from the bytes so every key
  /// type pins the same way the host computes it.
  static func subjectPublicKeyInfo(certificateDer: [UInt8]) -> ArraySlice<UInt8>? {
    var certificate = DerReader(certificateDer[...])
    guard var outer = certificate.enterSequence(), var tbs = outer.enterSequence() else { return nil }
    // Optional [0] version, then serial, signature algorithm, issuer, validity and subject.
    let skipped = tbs.peekTag == 0xA0 ? 6 : 5
    for _ in 0..<skipped {
      guard tbs.next() != nil else { return nil }
    }
    guard let spki = tbs.next(), spki.first == 0x30 else { return nil }
    return spki
  }
}

/// Walks DER elements. Tags in a certificate's outer structure fit in one byte.
private struct DerReader {
  private var bytes: ArraySlice<UInt8>

  init(_ bytes: ArraySlice<UInt8>) {
    self.bytes = bytes
  }

  var peekTag: UInt8? { bytes.first }

  /// The next whole element, tag and length included.
  mutating func next() -> ArraySlice<UInt8>? {
    guard let (header, length) = header(), bytes.count >= header + length else { return nil }
    let element = bytes.prefix(header + length)
    bytes = bytes.dropFirst(header + length)
    return element
  }

  /// The contents of the next element when it is a SEQUENCE.
  mutating func enterSequence() -> DerReader? {
    guard bytes.first == 0x30, let (header, _) = header(), let element = next() else { return nil }
    return DerReader(element.dropFirst(header))
  }

  private func header() -> (Int, Int)? {
    var index = bytes.startIndex
    guard index < bytes.endIndex else { return nil }
    index += 1
    guard index < bytes.endIndex else { return nil }
    let first = bytes[index]
    index += 1
    if first < 0x80 { return (2, Int(first)) }
    let count = Int(first & 0x7F)
    guard count > 0, count <= 4, bytes.endIndex - index >= count else { return nil }
    var length = 0
    for byte in bytes[index..<(index + count)] { length = length << 8 | Int(byte) }
    return (2 + count, length)
  }
}
