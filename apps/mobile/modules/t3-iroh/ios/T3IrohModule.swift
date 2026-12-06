import CFNetwork
import ExpoModulesCore
import Foundation
#if canImport(T3IrohFFI)
  import T3IrohFFI
#endif

public final class T3IrohModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3Iroh")

    Function("isAvailable") { () -> Bool in
      #if canImport(T3IrohFFI)
        return true
      #else
        return false
      #endif
    }

    /// Binds a loopback forwarder and starts dialing. Returns `{"id","port"}` or `{"error"}`.
    AsyncFunction("start") { (config: String) -> String in
      #if canImport(T3IrohFFI)
        return Self.take(config.withCString { t3_iroh_start($0) })
      #else
        return #"{"error":"unavailable"}"#
      #endif
    }

    Function("warm") { (id: Int) in
      #if canImport(T3IrohFFI)
        t3_iroh_warm(UInt64(id))
      #endif
    }

    Function("state") { (id: Int) -> String in
      #if canImport(T3IrohFFI)
        return Self.take(t3_iroh_state(UInt64(id)))
      #else
        return #"{"connected":false,"direct":false,"rttMs":0,"stopped":true}"#
      #endif
    }

    Function("stop") { (id: Int) in
      #if canImport(T3IrohFFI)
        t3_iroh_stop(UInt64(id))
      #endif
    }

    /// The HTTP proxy iOS uses for HTTPS, for the relay connection, or nil when none is set.
    Function("systemProxy") { () -> String? in
      guard let settings = CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any]
      else { return nil }
      for (enable, host, port) in [
        ("HTTPSEnable", "HTTPSProxy", "HTTPSPort"),
        (kCFNetworkProxiesHTTPEnable as String, kCFNetworkProxiesHTTPProxy as String, kCFNetworkProxiesHTTPPort as String),
      ] {
        guard (settings[enable] as? Int) == 1, let name = settings[host] as? String, !name.isEmpty,
          let number = settings[port] as? Int
        else { continue }
        return "http://\(name.contains(":") ? "[\(name)]" : name):\(number)"
      }
      return nil
    }
  }

  #if canImport(T3IrohFFI)
    private static func take(_ value: UnsafeMutablePointer<CChar>?) -> String {
      guard let value else { return #"{"error":"no result"}"# }
      defer { t3_iroh_string_free(value) }
      return String(cString: value)
    }
  #endif
}
