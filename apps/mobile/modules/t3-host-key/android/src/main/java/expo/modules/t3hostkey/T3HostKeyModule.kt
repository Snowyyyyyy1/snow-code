package expo.modules.t3hostkey

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.typedarray.Uint8Array
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.security.SecureRandom

class T3HostKeyModule : Module() {
  private val forwarders = HashMap<Pair<String, Int>, PinnedForwarder>()
  private val token = Base64.encodeToString(
    ByteArray(32).also(SecureRandom()::nextBytes),
    Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP,
  )
  private val sockets = PinnedWebSockets { event, payload -> sendEvent(event, payload) }
  private var connectivityManager: ConnectivityManager? = null
  private var networkCallback: ConnectivityManager.NetworkCallback? = null

  override fun definition() = ModuleDefinition {
    Name("T3HostKey")
    Events("open", "message", "error", "close", "forwarderChanged")

    OnCreate {
      registerNetworkCallback()
    }

    AsyncFunction("trust") { origin: String, pin: String ->
      val (host, port) = parseOrigin(origin)
      require(pin.matches(Regex("sha256/[A-Za-z0-9_-]{43}"))) { "Invalid host key pin" }
      val forwarder = synchronized(forwarders) {
        HostKeyPins.trust(host, port, pin)
        forwarders.getOrPut(host to port) { PinnedForwarder(host, port, token) }
      }
      mapOf(
        "forwarderOrigin" to "http://127.0.0.1:${forwarder.ensureListening()}",
        "token" to token,
        "mismatch" to HostKeyPins.hasMismatch(host, port),
      )
    }

    Function("hasMismatch") { origin: String ->
      val (host, port) = parseOrigin(origin)
      HostKeyPins.hasMismatch(host, port)
    }

    Function("isPinned") { origin: String ->
      val (host, port) = parseOrigin(origin)
      HostKeyPins.pin(host, port) != null
    }

    // Recovers the forwarder of a pinned origin after a JS reload dropped the module state.
    Function("forwarder") { origin: String ->
      val (host, port) = parseOrigin(origin)
      if (HostKeyPins.pin(host, port) == null) return@Function null
      runCatching {
        val forwarder = synchronized(forwarders) {
          forwarders.getOrPut(host to port) { PinnedForwarder(host, port, token) }
        }
        mapOf(
          "forwarderOrigin" to "http://127.0.0.1:${forwarder.ensureListening()}",
          "token" to token,
        )
      }.getOrNull()
    }

    AsyncFunction("ensureForwarder") { origin: String ->
      val (host, port) = parseOrigin(origin)
      if (HostKeyPins.pin(host, port) == null) return@AsyncFunction null
      val forwarder = synchronized(forwarders) {
        forwarders.getOrPut(host to port) { PinnedForwarder(host, port, token) }
      }
      mapOf(
        "forwarderOrigin" to "http://127.0.0.1:${forwarder.ensureListening()}",
        "token" to token,
      )
    }

    Function("connect") { url: String, protocols: List<String> -> sockets.connect(url, protocols) }
    Function("sendText") { id: Int, text: String -> sockets.send(id, text) }
    Function("sendBinary") { id: Int, bytes: Uint8Array ->
      sockets.send(id, ByteArray(bytes.byteLength).also { bytes.read(it, 0, it.size) })
    }
    Function("close") { id: Int, code: Int, reason: String -> sockets.close(id, code, reason) }

    OnDestroy {
      unregisterNetworkCallback()
      sockets.stop()
      synchronized(forwarders) {
        forwarders.values.forEach(PinnedForwarder::stop)
        forwarders.clear()
      }
    }
  }

  private fun registerNetworkCallback() {
    val context = appContext.reactContext ?: return
    val manager =
      context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    val callback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) = flushAllIdle()
      override fun onLost(network: Network) = flushAllIdle()
    }
    runCatching {
      manager.registerDefaultNetworkCallback(callback)
      connectivityManager = manager
      networkCallback = callback
    }
  }

  private fun unregisterNetworkCallback() {
    val manager = connectivityManager
    val callback = networkCallback
    connectivityManager = null
    networkCallback = null
    if (manager != null && callback != null) {
      runCatching { manager.unregisterNetworkCallback(callback) }
    }
  }

  private fun flushAllIdle() {
    val snapshot = synchronized(forwarders) { forwarders.values.toList() }
    snapshot.forEach(PinnedForwarder::flushIdle)
  }

  private fun parseOrigin(origin: String): Pair<String, Int> {
    val url = origin.toHttpUrl()
    require(url.isHttps && url.username.isEmpty() && url.password.isEmpty()) {
      "A pinned host needs an HTTPS origin"
    }
    return url.host to url.port
  }
}
