import Foundation

@main
struct T3E2eeCryptoTests {
  static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      fputs("FAIL: \(message)\n", stderr)
      exit(1)
    }
  }

  static func expectThrows(_ message: String, _ block: () throws -> Void) {
    do {
      try block()
      fputs("FAIL: expected error for \(message)\n", stderr)
      exit(1)
    } catch {
      // Expected
    }
  }

  static func main() throws {
    // 1. Round-trip empty, small, and 64 KiB payloads.
    let key = Data((0..<32).map { UInt8($0) })
    let nonce = Data([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
    let aad = Data("snow-e2ee-v1-aad".utf8)

    for size in [0, 17, 65_536] {
      let plaintext = Data((0..<size).map { UInt8(($0 * 29 + 7) & 0xff) })
      let sealed = try T3E2eeCryptoCore.seal(
        key: key,
        nonce: nonce,
        plaintext: plaintext,
        aad: aad
      )
      expect(sealed.count == size + 16, "sealed size mismatch for \(size)")
      let opened = try T3E2eeCryptoCore.open(
        key: key,
        nonce: nonce,
        ciphertextAndTag: sealed,
        aad: aad
      )
      expect(opened == plaintext, "round-trip mismatch for \(size)")
    }

    // 2. Tamper & AAD mismatch rejection.
    let sample = Data("hello-cryptokit".utf8)
    let sealed = try T3E2eeCryptoCore.seal(key: key, nonce: nonce, plaintext: sample, aad: aad)

    expectThrows("wrong AAD") {
      _ = try T3E2eeCryptoCore.open(
        key: key,
        nonce: nonce,
        ciphertextAndTag: sealed,
        aad: Data("wrong-aad".utf8)
      )
    }

    var tampered = sealed
    tampered[tampered.count - 1] ^= 0xff
    expectThrows("tampered tag") {
      _ = try T3E2eeCryptoCore.open(
        key: key,
        nonce: nonce,
        ciphertextAndTag: tampered,
        aad: aad
      )
    }

    var wrongKey = key
    wrongKey[0] ^= 0x01
    expectThrows("wrong key") {
      _ = try T3E2eeCryptoCore.open(
        key: wrongKey,
        nonce: nonce,
        ciphertextAndTag: sealed,
        aad: aad
      )
    }

    expectThrows("short key") {
      _ = try T3E2eeCryptoCore.seal(
        key: Data(repeating: 0, count: 16),
        nonce: nonce,
        plaintext: sample,
        aad: aad
      )
    }

    // 3. Deterministic NIST/WebCrypto AES-256-GCM vector check (all-zero key, nonce, empty plaintext/aad).
    let zeroKey = Data(repeating: 0, count: 32)
    let zeroNonce = Data(repeating: 0, count: 12)
    let zeroSealed = try T3E2eeCryptoCore.seal(
      key: zeroKey,
      nonce: zeroNonce,
      plaintext: Data(),
      aad: Data()
    )
    let expectedHex = "530f8afbc74536b9a963b4f1c4cb738b"
    let actualHex = zeroSealed.map { String(format: "%02x", $0) }.joined()
    expect(actualHex == expectedHex, "NIST AES-256-GCM vector mismatch: \(actualHex)")

    print("T3E2eeCryptoTests: all CryptoKit AES-256-GCM assertions passed.")
  }
}
