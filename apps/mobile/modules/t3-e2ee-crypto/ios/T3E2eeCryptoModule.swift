import ExpoModulesCore
import Foundation

public final class T3E2eeCryptoModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3E2eeCrypto")

    AsyncFunction("seal") { (key: Data, nonce: Data, plaintext: Data, aad: Data) -> Data in
      try T3E2eeCryptoCore.seal(key: key, nonce: nonce, plaintext: plaintext, aad: aad)
    }

    AsyncFunction("open") { (key: Data, nonce: Data, ciphertextAndTag: Data, aad: Data) -> Data in
      try T3E2eeCryptoCore.open(
        key: key,
        nonce: nonce,
        ciphertextAndTag: ciphertextAndTag,
        aad: aad
      )
    }
  }
}
