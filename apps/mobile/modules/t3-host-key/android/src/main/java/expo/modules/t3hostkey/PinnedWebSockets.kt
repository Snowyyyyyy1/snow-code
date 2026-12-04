package expo.modules.t3hostkey

import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * [INPUT]: Pinned WSS URLs and the host-key trust manager.
 * [OUTPUT]: Per-connection WebSocket events for the mobile RPC socket.
 * [POS]: OkHttp transport for saved pinned origins.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
internal class PinnedWebSockets(private val emit: (String, Map<String, Any>) -> Unit) {
  private val nextId = AtomicInteger(1)
  private val sockets = ConcurrentHashMap<Int, WebSocket>()
  private val clients = ConcurrentHashMap<Int, OkHttpClient>()

  @Synchronized
  fun connect(address: String, protocols: List<String>): Int {
    val request = Request.Builder().url(address)
    if (protocols.isNotEmpty()) request.header("Sec-WebSocket-Protocol", protocols.joinToString(", "))
    val upgrade = request.build()
    val host = upgrade.url.host
    val port = upgrade.url.port
    require(upgrade.url.isHttps && HostKeyPins.pin(host, port) != null) { "A pinned socket needs a WSS origin" }

    val trust = PinnedTrustManager(host, port)
    val client = OkHttpClient.Builder()
      .sslSocketFactory(trust.socketFactory(), trust)
      .hostnameVerifier { _, session -> trust.accepts(session) }
      .connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
      .followRedirects(false)
      .retryOnConnectionFailure(false)
      .build()
    val id = nextId.getAndIncrement()
    clients[id] = client
    sockets[id] = client.newWebSocket(upgrade, object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        emit("open", mapOf("id" to id))
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        emit("message", mapOf("id" to id, "text" to text))
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        emit("message", mapOf("id" to id, "dataBase64" to bytes.base64()))
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        finish(id, code, reason, true)
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        val message = if (HostKeyPins.hasMismatch(host, port)) "host key mismatch" else "WebSocket connection failed"
        synchronized(this@PinnedWebSockets) {
          if (!sockets.containsKey(id)) return
          emit("error", mapOf("id" to id, "message" to message))
          finish(id, 1006, message, false)
        }
      }
    })
    return id
  }

  fun send(id: Int, text: String) {
    sockets[id]?.send(text)
  }

  fun send(id: Int, bytes: ByteArray) {
    sockets[id]?.send(bytes.toByteString())
  }

  fun close(id: Int, code: Int, reason: String) {
    sockets[id]?.close(code, reason)
  }

  @Synchronized
  fun stop() {
    val active = sockets.values.toList()
    sockets.clear()
    active.forEach(WebSocket::cancel)
    clients.values.forEach { client ->
      client.dispatcher.executorService.shutdown()
      client.connectionPool.evictAll()
    }
    clients.clear()
  }

  @Synchronized
  private fun finish(id: Int, code: Int, reason: String, clean: Boolean) {
    if (sockets.remove(id) == null) return
    clients.remove(id)?.let { client ->
      client.dispatcher.executorService.shutdown()
      client.connectionPool.evictAll()
    }
    emit("close", mapOf("id" to id, "code" to code, "reason" to reason, "wasClean" to clean))
  }
}
