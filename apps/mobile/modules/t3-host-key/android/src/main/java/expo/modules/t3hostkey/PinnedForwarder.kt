package expo.modules.t3hostkey

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.cert.X509Certificate
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLSocket
import kotlin.concurrent.thread
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl

private const val MAX_HEAD_BYTES = 64 * 1024
private const val MAX_LINE_BYTES = 8 * 1024
private const val READ_CHUNK_BYTES = 64 * 1024
private const val MAX_CLIENTS = 64
private const val MAX_IDLE_UPSTREAMS = 6
private const val MAX_CHUNK_SIZE_DIGITS = 15
private const val MISMATCH_BODY = "host key mismatch"

// The host keeps idle sockets for 95 s; a reused one the relay dropped is retried once.
private const val UPSTREAM_IDLE_MS = 60_000L
private const val UPSTREAM_CONNECT_TIMEOUT_MS = 8_000
private const val REQUEST_HEAD_TIMEOUT_MS = 10_000L
private const val TRANSFER_IDLE_TIMEOUT_MS = 30_000L
private val CRLF = byteArrayOf(13, 10)

internal class ForwarderException(message: String) : IOException(message)

private fun Throwable.causedByMismatch() =
  generateSequence(this) { it.cause }.any { it is HostKeyMismatchException }

private fun HttpHead.requireStatus() = status ?: throw ForwarderException("malformed status")

private val idleWatchdogScheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
  Thread(runnable, "t3-host-key-idle").apply { isDaemon = true }
}

/** Closes both ends after no byte moves in either direction; active one-way streams stay open. */
private class IdleWatchdog(private val timeoutMs: Long, private val client: Wire) {
  private val upstreamLock = Any()
  private var upstream: Wire? = null

  @Volatile private var lastActivity = System.nanoTime()

  @Volatile private var stopped = false
  private val checkMs = maxOf(25L, timeoutMs / 2)
  private val task = idleWatchdogScheduler.scheduleWithFixedDelay(
    ::closeWhenIdle,
    timeoutMs,
    checkMs,
    TimeUnit.MILLISECONDS
  )

  fun activity() {
    lastActivity = System.nanoTime()
  }

  fun watchUpstream(wire: Wire) {
    wire.onActivity = ::activity
    synchronized(upstreamLock) { upstream = wire }
  }

  fun unwatchUpstream(wire: Wire) {
    wire.onActivity = null
    synchronized(upstreamLock) { if (upstream === wire) upstream = null }
  }

  fun stop() {
    stopped = true
    task.cancel(false)
  }

  private fun closeWhenIdle() {
    if (stopped || System.nanoTime() - lastActivity < timeoutMs * 1_000_000L) return
    stop()
    client.close()
    synchronized(upstreamLock) { upstream?.close() }
  }
}

/**
 * Plain HTTP on 127.0.0.1 in, TLS checked against one origin's host key out. Players and web
 * views that cannot check a host key load the host through it. A request whose path does not
 * start with this launch's token is refused, so other apps on the device cannot use it.
 */
internal class PinnedForwarder(
  val host: String,
  val port: Int,
  private val token: String,
  private val requestHeadTimeoutMs: Long = REQUEST_HEAD_TIMEOUT_MS,
  private val transferIdleTimeoutMs: Long = TRANSFER_IDLE_TIMEOUT_MS
) {
  private var server: ServerSocket? = null
  private var boundPort = 0
  private val clients = AtomicInteger()
  private val trust = PinnedTrustManager(host, port)
  private val tlsFactory by lazy(trust::socketFactory)
  private val idle = ArrayDeque<Pair<Wire, Long>>()

  private val authority =
    (if (':' in host) "[$host]" else host) + (if (port == 443) "" else ":$port")
  private val upstreamOrigin = "https://$authority"
  private val localOrigin get() = "http://127.0.0.1:$boundPort"

  /**
   * Binds the same port again after a failure: URLs handed out earlier name it. Falls back to an
   * ephemeral port if the OS reclaimed the old one.
   */
  @Synchronized
  fun ensureListening(): Int {
    server?.let { if (!it.isClosed) return boundPort }
    val loopback = InetAddress.getByName("127.0.0.1")
    val socket = bindLoopback(loopback, boundPort)
    boundPort = socket.localPort
    server = socket
    thread(name = "t3-host-key-forwarder", isDaemon = true) { accept(socket) }
    return boundPort
  }

  private fun bindLoopback(loopback: InetAddress, preferredPort: Int): ServerSocket {
    val socket = ServerSocket()
    socket.reuseAddress = true
    return try {
      socket.bind(InetSocketAddress(loopback, preferredPort))
      socket
    } catch (error: IOException) {
      runCatching { socket.close() }
      if (preferredPort == 0) throw error
      ServerSocket().apply {
        reuseAddress = true
        bind(InetSocketAddress(loopback, 0))
      }
    }
  }

  /** Closes and removes all pooled idle upstream sockets, e.g. on a network switch. */
  fun flushIdle() {
    synchronized(idle) {
      for ((wire, _) in idle) wire.close()
      idle.clear()
    }
  }

  @Synchronized
  fun stop() {
    server?.close()
    server = null
    flushIdle()
  }

  private fun accept(server: ServerSocket) {
    while (!server.isClosed) {
      val socket = runCatching { server.accept() }.getOrNull() ?: break
      if (clients.incrementAndGet() > MAX_CLIENTS) {
        clients.decrementAndGet()
        socket.close()
      } else {
        socket.keepAlive = true
        socket.tcpNoDelay = true
        thread(name = "t3-host-key-client", isDaemon = true) {
          try {
            serve(Wire(socket))
          } finally {
            clients.decrementAndGet()
          }
        }
      }
    }
  }

  private fun serve(client: Wire) {
    val watchdog = IdleWatchdog(transferIdleTimeoutMs, client)
    client.onActivity = watchdog::activity
    try {
      var another = true
      while (another) another = serveRequest(client, watchdog)
    } catch (_: IOException) {
    } finally {
      watchdog.stop()
      client.close()
    }
  }

  /** Reads one request and answers it. Returns whether the client may send another. */
  private fun serveRequest(client: Wire, watchdog: IdleWatchdog): Boolean {
    val bytes = client.readHead(requestHeadTimeoutMs) ?: return false
    val request = HttpHead.parse(bytes)
    val upstreamHead = request?.let(::rewriteRequest)
    return if (request != null && upstreamHead != null) {
      exchange(request, upstreamHead, client, watchdog)
    } else {
      client.write(response("403 Forbidden"))
      false
    }
  }

  /** Sends one request and relays its response. Returns whether the client may send another. */
  private fun exchange(
    request: HttpHead,
    upstreamHead: HttpHead,
    client: Wire,
    watchdog: IdleWatchdog
  ): Boolean {
    val requestFraming = request.requestFraming()
    return when {
      HostKeyPins.hasMismatch(host, port) ->
        refuse(client, response("502 Bad Gateway", MISMATCH_BODY))
      requestFraming == null -> refuse(client, response("400 Bad Request"))
      else -> forward(request, requestFraming, upstreamHead, client, watchdog)
    }
  }

  /** Writes the refusal. The client may not send another request. */
  private fun refuse(client: Wire, reply: ByteArray): Boolean {
    client.write(reply)
    return false
  }

  private fun forward(
    request: HttpHead,
    requestFraming: Framing,
    upstreamHead: HttpHead,
    client: Wire,
    watchdog: IdleWatchdog
  ): Boolean {
    if (request.expectsContinue) client.write("HTTP/1.1 100 Continue\r\n\r\n".toByteArray())
    val sent = try {
      send(upstreamHead, requestFraming, client, watchdog)
    } catch (error: IOException) {
      val body = if (error.causedByMismatch()) MISMATCH_BODY else ""
      client.write(response("502 Bad Gateway", body))
      null
    }
    return sent != null && relayResponse(request, upstreamHead, sent, client, watchdog)
  }

  /** Copies the response to the client. Returns whether the client may send another request. */
  private fun relayResponse(
    request: HttpHead,
    upstreamHead: HttpHead,
    sent: Pair<Wire, HttpHead>,
    client: Wire,
    watchdog: IdleWatchdog
  ): Boolean {
    val (upstream, upstreamResponse) = sent
    val framing = upstreamResponse.responseFraming(request.method)
    try {
      val target = upstreamHead.requestLine?.second ?: "/"
      client.write(rewriteResponse(upstreamResponse, target).bytes())
      if (upstreamResponse.status == 101) {
        watchdog.unwatchUpstream(upstream)
        watchdog.stop()
        client.onActivity = null
        pipe(client, upstream)
        return false
      }
      copyBody(framing, upstream, client)
    } catch (error: IOException) {
      upstream.close()
      throw error
    }
    watchdog.unwatchUpstream(upstream)
    val reusable = framing != Framing.UntilClose && !upstreamResponse.closesConnection
    if (reusable) release(upstream) else upstream.close()
    return framing != Framing.UntilClose && !request.closesConnection
  }

  /**
   * A pooled connection the host has since closed fails before any response byte arrives. A
   * request without a body is safe to send again on a fresh connection.
   */
  private fun send(
    head: HttpHead,
    framing: Framing,
    client: Wire,
    watchdog: IdleWatchdog
  ): Pair<Wire, HttpHead> {
    var allowReuse = true
    while (true) {
      val pooled = if (allowReuse) takeIdle() else null
      val upstream = pooled ?: openTls()
      watchdog.watchUpstream(upstream)
      try {
        upstream.write(head.bytes())
        copyBody(framing, client, upstream)
        return upstream to finalResponseHead(upstream, client)
      } catch (error: IOException) {
        watchdog.unwatchUpstream(upstream)
        upstream.close()
        if (pooled == null || framing != Framing.None ||
          head.method !in setOf("GET", "HEAD")
        ) {
          throw error
        }
        allowReuse = false
      }
    }
  }

  /** Any failure closes the plain socket. A host key mismatch leaves as an IOException. */
  private fun openTls(): Wire {
    val plain = Socket()
    var wire: Wire? = null
    try {
      plain.keepAlive = true
      plain.tcpNoDelay = true
      plain.connect(InetSocketAddress(host, port), UPSTREAM_CONNECT_TIMEOUT_MS)
      val tls = tlsFactory.createSocket(plain, host, port, true) as SSLSocket
      tls.soTimeout = UPSTREAM_CONNECT_TIMEOUT_MS
      tls.startHandshake()
      if (!trust.accepts(tls.session)) throw HostKeyMismatchException(host, port)
      tls.soTimeout = 0
      wire = Wire(tls, HostKeyPins.pinOf(tls.session.peerCertificates.first() as X509Certificate))
      return wire
    } catch (error: HostKeyMismatchException) {
      throw IOException(error)
    } finally {
      if (wire == null) plain.close()
    }
  }

  /** Interim responses other than 101 go straight to the client. */
  private fun finalResponseHead(upstream: Wire, client: Wire): HttpHead {
    while (true) {
      val bytes = upstream.readHead() ?: throw ForwarderException("upstream closed")
      val head = HttpHead.parse(bytes) ?: throw ForwarderException("malformed response")
      val status = head.requireStatus()
      if (status !in 100..199 || status == 101) return head
      client.write(bytes)
    }
  }

  private fun takeIdle(): Wire? = synchronized(idle) {
    val now = System.currentTimeMillis()
    while (idle.isNotEmpty()) {
      val (wire, since) = idle.removeLast()
      if (now - since < UPSTREAM_IDLE_MS && wire.pin == HostKeyPins.pin(host, port)) return wire
      wire.close()
    }
    null
  }

  private fun release(wire: Wire) {
    val kept = synchronized(idle) {
      if (idle.size >=
        MAX_IDLE_UPSTREAMS
      ) {
        false
      } else {
        idle.addLast(wire to System.currentTimeMillis()).let { true }
      }
    }
    if (!kept) wire.close()
  }

  /**
   * The token leaves the path, and the host sees its own name in Host, Origin and Referer, so
   * its origin checks pass for pages loaded through here.
   */
  fun rewriteRequest(request: HttpHead): HttpHead? {
    val startLine = upstreamStartLine(request) ?: return null
    val head = request.copy(startLine = startLine)
    head.set("Host", authority)
    val local = localOrigin
    if (head.value("Origin") == local) head.set("Origin", upstreamOrigin)
    head.value("Referer")?.let { referer ->
      val tokenBase = "$local/$token"
      when {
        referer.startsWith(tokenBase) -> head.set(
          "Referer",
          upstreamOrigin + referer.removePrefix(tokenBase)
        )
        referer.startsWith("$local/") -> head.set(
          "Referer",
          upstreamOrigin + referer.removePrefix(local)
        )
      }
    }
    if (request.expectsContinue) head.remove("Expect")
    return head
  }

  /** The request line without the token, or null when the request could leave the pinned origin. */
  private fun upstreamStartLine(request: HttpHead): String? {
    val (method, target, version) = request.requestLine ?: return null
    val path = strip(token, target)?.takeUnless {
      method == "CONNECT" || it.startsWith("//") || '\\' in it
    }
    return path?.let { "$method $it $version" }
  }

  fun rewriteResponse(response: HttpHead, target: String): HttpHead {
    val head = response.copy()
    val local = localOrigin
    head.value("Location")?.let { location ->
      // Native clients can follow redirects without calling back into JavaScript.
      head.remove("Location")
      val url = runCatching { (upstreamOrigin + target).toHttpUrl().resolve(location) }.getOrNull()
      if (url != null && staysOnPinnedOrigin(url)) {
        val query = url.encodedQuery?.let { "?$it" }.orEmpty()
        val fragment = url.encodedFragment?.let { "#$it" }.orEmpty()
        head.set("Location", "$local/$token${url.encodedPath}$query$fragment")
      }
    }
    val allowedOrigin = head.value("Access-Control-Allow-Origin")
    if (allowedOrigin == upstreamOrigin) head.set("Access-Control-Allow-Origin", local)
    head.set("Referrer-Policy", "no-referrer")
    return head
  }

  private fun staysOnPinnedOrigin(url: HttpUrl): Boolean {
    val sameOrigin = url.isHttps && url.host == host && url.port == port
    val anonymous = url.username.isEmpty() && url.password.isEmpty()
    return sameOrigin && anonymous
  }

  companion object {
    /** The path after `/<token>`, or null when the target does not start with it. */
    fun strip(token: String, target: String): String? {
      val prefix = "/$token"
      if (!target.startsWith(prefix)) return null
      val rest = target.substring(prefix.length)
      return when {
        rest.isEmpty() -> "/"
        rest.startsWith("/") -> rest
        rest.startsWith("?") -> "/$rest"
        else -> null
      }
    }

    private fun response(status: String, body: String = ""): ByteArray =
      (
        "HTTP/1.1 $status\r\nContent-Length: ${body.toByteArray().size}\r\n" +
          "Connection: close\r\n\r\n$body"
        ).toByteArray()

    fun copyBody(framing: Framing, source: Wire, sink: Wire) {
      when (framing) {
        Framing.None -> Unit
        is Framing.Length -> copy(framing.length, source, sink)
        Framing.Chunked -> copyChunked(source, sink)
        Framing.UntilClose -> while (true) sink.write(source.readSome(READ_CHUNK_BYTES) ?: return)
      }
    }

    private fun copyChunked(source: Wire, sink: Wire) {
      while (true) {
        val line = source.readLine()
        sink.write(line)
        val size = chunkSize(line) ?: throw ForwarderException("malformed chunk")
        if (size == 0L) {
          copyTrailers(source, sink)
          return
        }
        copy(size + CRLF.size, source, sink)
      }
    }

    /** The trailer lines, then the empty line that ends the message. */
    private fun copyTrailers(source: Wire, sink: Wire) {
      do {
        val trailer = source.readLine()
        sink.write(trailer)
      } while (!trailer.contentEquals(CRLF))
    }

    private fun copy(length: Long, source: Wire, sink: Wire) {
      var remaining = length
      while (remaining > 0) {
        val bytes = source.readSome(minOf(remaining, READ_CHUNK_BYTES.toLong()).toInt())
          ?: throw ForwarderException("truncated body")
        sink.write(bytes)
        remaining -= bytes.size
      }
    }

    fun chunkSize(line: ByteArray): Long? {
      val text = String(line, Charsets.ISO_8859_1).substringBefore(';').substringBefore('\r')
      return text.trim().takeIf(::isHexNumber)?.toLongOrNull(16)
    }

    /** One to 15 ASCII hex digits, so the value fits a Long. */
    private fun isHexNumber(text: String): Boolean {
      val sized = text.isNotEmpty() && text.length <= MAX_CHUNK_SIZE_DIGITS
      return sized && text.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }
    }

    /** After a 101 both sides speak another protocol; bytes flow until either side closes. */
    private fun pipe(client: Wire, upstream: Wire) {
      try {
        client.takeBuffered().takeIf { it.isNotEmpty() }?.let(upstream::write)
        upstream.takeBuffered().takeIf { it.isNotEmpty() }?.let(client::write)
      } catch (_: IOException) {
        upstream.close()
        return
      }
      val toClient = thread(name = "t3-host-key-pipe", isDaemon = true) { pump(upstream, client) }
      pump(client, upstream)
      toClient.join()
    }

    private fun pump(source: Wire, sink: Wire) {
      try {
        while (true) sink.write(source.readSome(READ_CHUNK_BYTES) ?: break)
      } catch (_: IOException) {
      } finally {
        source.close()
        sink.close()
      }
    }
  }
}

internal sealed class Framing {
  object None : Framing()
  data class Length(val length: Long) : Framing()
  object Chunked : Framing()
  object UntilClose : Framing()
}

/** An HTTP/1.1 head. Field bytes are kept as Latin-1 so every byte survives the round trip. */
internal class HttpHead private constructor(
  val startLine: String,
  private val fields: MutableList<Pair<String, String>>
) {
  fun copy(startLine: String = this.startLine) = HttpHead(startLine, fields.toMutableList())

  fun bytes(): ByteArray = buildString {
    append(startLine).append("\r\n")
    for ((name, value) in fields) append(name).append(": ").append(value).append("\r\n")
    append("\r\n")
  }.toByteArray(Charsets.ISO_8859_1)

  val requestLine: Triple<String, String, String>?
    get() {
      val parts = startLine.split(' ')
      if (parts.size != 3 || (parts[2] != "HTTP/1.0" && parts[2] != "HTTP/1.1")) return null
      return Triple(parts[0], parts[1], parts[2])
    }

  val method: String get() = requestLine?.first ?: ""

  val status: Int?
    get() {
      val parts = startLine.split(' ', limit = 3)
      if (parts.size < 2 || !parts[0].startsWith("HTTP/1.")) return null
      return parts[1].toIntOrNull()
    }

  fun value(name: String): String? = fields.firstOrNull {
    it.first.equals(name, ignoreCase = true)
  }?.second

  private fun tokens(name: String): List<String> =
    fields.filter { it.first.equals(name, ignoreCase = true) }
      .flatMap { it.second.split(',') }
      .map { it.trim().lowercase() }

  fun set(name: String, value: String) {
    remove(name)
    fields.add(name to value)
  }

  fun remove(name: String) {
    fields.removeAll { it.first.equals(name, ignoreCase = true) }
  }

  val expectsContinue: Boolean get() = "100-continue" in tokens("Expect")

  val closesConnection: Boolean
    get() = "close" in tokens("Connection") || startLine.endsWith("HTTP/1.0") ||
      startLine.startsWith("HTTP/1.0")

  /** Null when the framing is malformed. */
  fun requestFraming(): Framing? {
    val encodings = tokens("Transfer-Encoding")
    val lengths = fields.filter { it.first.equals("Content-Length", ignoreCase = true) }
    return when {
      encodings.isNotEmpty() ->
        if (encodings == listOf("chunked") && lengths.isEmpty()) Framing.Chunked else null
      lengths.isEmpty() -> Framing.None
      lengths.size == 1 -> lengthFraming(lengths.first().second)
      else -> null
    }
  }

  /** Null unless the value is plain ASCII digits that fit a Long. */
  private fun lengthFraming(value: String): Framing? {
    val digits = value.isNotEmpty() && value.all { it in '0'..'9' }
    val count = if (digits) value.toLongOrNull() else null
    return when (count) {
      null -> null
      0L -> Framing.None
      else -> Framing.Length(count)
    }
  }

  fun responseFraming(requestMethod: String): Framing {
    val code = status
    return when {
      code == null -> Framing.UntilClose
      requestMethod == "HEAD" || hasNoBody(code) -> Framing.None
      else -> framingFromHeaders()
    }
  }

  private fun hasNoBody(status: Int) = status in 100..199 || status == 204 || status == 304

  private fun framingFromHeaders(): Framing {
    val encodings = tokens("Transfer-Encoding")
    val length = value("Content-Length")?.toLongOrNull()?.takeIf { it >= 0 }
    return when {
      encodings.lastOrNull() == "chunked" -> Framing.Chunked
      encodings.isNotEmpty() -> Framing.UntilClose
      length == null -> Framing.UntilClose
      length == 0L -> Framing.None
      else -> Framing.Length(length)
    }
  }

  companion object {
    fun parse(bytes: ByteArray): HttpHead? {
      val lines = String(bytes, Charsets.ISO_8859_1).split("\r\n").dropLastWhile { it.isEmpty() }
      val first = lines.firstOrNull()?.takeIf { it.isNotEmpty() }
      val fields = lines.drop(1).map(::parseField)
      if (first == null || null in fields) return null
      return HttpHead(first, fields.filterNotNull().toMutableList())
    }

    private fun parseField(line: String): Pair<String, String>? {
      val colon = line.indexOf(':')
      if (colon <= 0) return null
      val name = line.substring(0, colon)
      val value = line.substring(colon + 1)
      return if (isFieldName(name) && isFieldValue(value)) name to value.trim() else null
    }

    private fun isFieldName(name: String) = name.all { it in '!'..'~' }

    private fun isFieldValue(value: String) =
      value.all { it == '\t' || (it.code >= 32 && it.code != 127) }
  }
}

/** Buffered blocking reads and writes over one socket. */
internal class Wire(private val socket: Socket, val pin: String? = null) {
  private val input = socket.getInputStream()
  private val output = socket.getOutputStream()
  private var buffer = ByteArray(READ_CHUNK_BYTES)
  private var length = 0

  @Volatile var onActivity: (() -> Unit)? = null

  fun close() = runCatching { socket.close() }.let { }

  /** Bytes read past the last parsed head, handed over when the connection changes protocol. */
  fun takeBuffered(): ByteArray = consume(length)

  /** Null when the peer closed before sending anything. `timeoutMs` is a total head deadline. */
  fun readHead(timeoutMs: Long? = null): ByteArray? {
    val previousTimeout = socket.soTimeout
    val deadline = timeoutMs?.let { System.nanoTime() + it * 1_000_000L }
    try {
      return scanHead(deadline)
    } finally {
      if (timeoutMs != null) runCatching { socket.soTimeout = previousTimeout }
    }
  }

  private fun scanHead(deadline: Long?): ByteArray? {
    var searchFrom = 0
    while (true) {
      val end = find(byteArrayOf(13, 10, 13, 10), searchFrom)
      if (end >= 0) return consume(end + 4)
      if (length > MAX_HEAD_BYTES) throw ForwarderException("head too large")
      searchFrom = maxOf(0, length - 3)
      if (!fill(deadline)) {
        if (length == 0) return null
        throw ForwarderException("truncated head")
      }
    }
  }

  fun readLine(): ByteArray {
    var searchFrom = 0
    while (true) {
      val end = find(CRLF, searchFrom)
      if (end >= 0) return consume(end + 2)
      if (length > MAX_LINE_BYTES) throw ForwarderException("line too long")
      searchFrom = maxOf(0, length - 1)
      if (!fill()) throw ForwarderException("truncated line")
    }
  }

  /** Up to [max] bytes, or null once the peer closed. */
  fun readSome(max: Int): ByteArray? {
    if (length == 0 && !fill()) return null
    return consume(minOf(max, length))
  }

  fun write(bytes: ByteArray) {
    output.write(bytes)
    output.flush()
    onActivity?.invoke()
  }

  private fun fill(deadline: Long? = null): Boolean {
    if (deadline != null) {
      val remaining = (deadline - System.nanoTime()) / 1_000_000L
      if (remaining <= 0) throw ForwarderException("request head timeout")
      socket.soTimeout = remaining.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
    }
    if (length == buffer.size) buffer = buffer.copyOf(buffer.size * 2)
    val read = input.read(buffer, length, buffer.size - length)
    if (read <= 0) return false
    length += read
    onActivity?.invoke()
    return true
  }

  private fun consume(count: Int): ByteArray {
    val bytes = buffer.copyOf(count)
    System.arraycopy(buffer, count, buffer, 0, length - count)
    length -= count
    return bytes
  }

  private fun find(needle: ByteArray, from: Int): Int {
    var index = from
    while (index <= length - needle.size) {
      var match = true
      for (offset in needle.indices) {
        if (buffer[index + offset] != needle[offset]) {
          match = false
          break
        }
      }
      if (match) return index
      index += 1
    }
    return -1
  }
}
