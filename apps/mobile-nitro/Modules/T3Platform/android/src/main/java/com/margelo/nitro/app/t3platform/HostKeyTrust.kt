package com.margelo.nitro.app.t3platform

import android.util.Base64
import java.security.SecureRandom
import okhttp3.HttpUrl.Companion.toHttpUrl

/**
 * Pinned origins and their loopback forwarders. A pinned origin is reached only through its
 * forwarder (HTTP) or a socket with its own pinned TLS context (WebSocket), never by CA trust.
 */
internal object HostKeyTrust {
  private val forwarders = HashMap<Pair<String, Int>, PinnedForwarder>()
  private val token = Base64.encodeToString(
    ByteArray(32).also(SecureRandom()::nextBytes),
    Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP,
  )

  fun trust(origin: String, pin: String): HostKeyForwarder {
    val (host, port) = parseOrigin(origin)
    require(pin.matches(Regex("sha256/[A-Za-z0-9_-]{43}"))) { "Invalid host key pin" }
    val forwarder = synchronized(forwarders) {
      HostKeyPins.trust(host, port, pin)
      forwarders.getOrPut(host to port) { PinnedForwarder(host, port, token) }
    }
    return HostKeyForwarder(
      "http://127.0.0.1:${forwarder.ensureListening()}",
      token,
      HostKeyPins.hasMismatch(host, port),
    )
  }

  fun isPinned(origin: String): Boolean =
    runCatching { parseOrigin(origin) }.getOrNull()?.let { (host, port) -> HostKeyPins.pin(host, port) != null } == true

  fun hasMismatch(origin: String): Boolean =
    runCatching { parseOrigin(origin) }.getOrNull()?.let { (host, port) -> HostKeyPins.hasMismatch(host, port) } == true

  /** Recovers a pinned origin's forwarder after a JS reload dropped the JS side's table. */
  fun forwarder(origin: String): HostKeyForwarder? {
    val (host, port) = runCatching { parseOrigin(origin) }.getOrNull() ?: return null
    if (HostKeyPins.pin(host, port) == null) return null
    return runCatching {
      val forwarder = synchronized(forwarders) {
        forwarders.getOrPut(host to port) { PinnedForwarder(host, port, token) }
      }
      HostKeyForwarder(
        "http://127.0.0.1:${forwarder.ensureListening()}",
        token,
        HostKeyPins.hasMismatch(host, port),
      )
    }.getOrNull()
  }

  private fun parseOrigin(origin: String): Pair<String, Int> {
    val url = origin.toHttpUrl()
    require(url.isHttps && url.username.isEmpty() && url.password.isEmpty()) {
      "A pinned host needs an HTTPS origin"
    }
    return url.host to url.port
  }
}
