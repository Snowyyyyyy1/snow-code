import CryptoKit
import Foundation

public enum T3E2eeCryptoError: Error, LocalizedError, Equatable {
  case invalidKeyLength(Int)
  case invalidNonceLength(Int)
  case ciphertextTooShort(Int)
  case authenticationFailed

  public var errorDescription: String? {
    switch self {
    case .invalidKeyLength(let actual):
      return "Expected 32-byte AES-256 key, got \(actual)."
    case .invalidNonceLength(let actual):
      return "Expected 12-byte GCM nonce, got \(actual)."
    case .ciphertextTooShort(let actual):
      return "Ciphertext shorter than 16-byte GCM tag (\(actual))."
    case .authenticationFailed:
      return "AES-256-GCM authentication failed."
    }
  }
}

public enum T3E2eeCryptoCore {
  public static let keyLength = 32
  public static let nonceLength = 12
  public static let tagLength = 16

  public static func seal(
    key: Data,
    nonce: Data,
    plaintext: Data,
    aad: Data
  ) throws -> Data {
    guard key.count == keyLength else {
      throw T3E2eeCryptoError.invalidKeyLength(key.count)
    }
    guard nonce.count == nonceLength else {
      throw T3E2eeCryptoError.invalidNonceLength(nonce.count)
    }
    let symmetricKey = SymmetricKey(data: key)
    let gcmNonce = try AES.GCM.Nonce(data: nonce)
    let sealedBox = try AES.GCM.seal(
      plaintext,
      using: symmetricKey,
      nonce: gcmNonce,
      authenticating: aad
    )
    var output = Data(capacity: sealedBox.ciphertext.count + sealedBox.tag.count)
    output.append(sealedBox.ciphertext)
    output.append(sealedBox.tag)
    return output
  }

  public static func open(
    key: Data,
    nonce: Data,
    ciphertextAndTag: Data,
    aad: Data
  ) throws -> Data {
    guard key.count == keyLength else {
      throw T3E2eeCryptoError.invalidKeyLength(key.count)
    }
    guard nonce.count == nonceLength else {
      throw T3E2eeCryptoError.invalidNonceLength(nonce.count)
    }
    guard ciphertextAndTag.count >= tagLength else {
      throw T3E2eeCryptoError.ciphertextTooShort(ciphertextAndTag.count)
    }
    let symmetricKey = SymmetricKey(data: key)
    let gcmNonce = try AES.GCM.Nonce(data: nonce)
    let splitIndex = ciphertextAndTag.index(ciphertextAndTag.endIndex, offsetBy: -tagLength)
    let ciphertext = ciphertextAndTag[ciphertextAndTag.startIndex..<splitIndex]
    let tag = ciphertextAndTag[splitIndex..<ciphertextAndTag.endIndex]
    do {
      let sealedBox = try AES.GCM.SealedBox(nonce: gcmNonce, ciphertext: ciphertext, tag: tag)
      return try AES.GCM.open(sealedBox, using: symmetricKey, authenticating: aad)
    } catch {
      throw T3E2eeCryptoError.authenticationFailed
    }
  }
}
