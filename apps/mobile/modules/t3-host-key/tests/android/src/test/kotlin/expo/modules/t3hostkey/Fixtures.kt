package expo.modules.t3hostkey

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.KeyFactory
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Base64
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import kotlin.concurrent.thread

// Computed with openssl over each fixture's SubjectPublicKeyInfo, the way the host computes it.
const val PINNED_PIN = "sha256/j0vh-ZzYqGGtUvfmqYyNqOjVlEYQn_vyxlWuLDEsBvg"
const val OTHER_PIN = "sha256/N_yLbNPlAYg6miALS9VSOj-ORhchPiHMKH2XqIr0LmQ"

private const val BLANK_LINE = "\r\n\r\n"
private const val LINE_END = "\r\n"
private const val DEFAULT_WAIT_MS = 10_000
private const val CLOSE_WAIT_MS = 2_000
private val contentLength = Regex("Content-Length: (\\d+)", RegexOption.IGNORE_CASE)

object Fixtures {
  private val directory = File(System.getProperty("fixtures"))

  private fun pem(name: String): ByteArray =
    Base64.getMimeDecoder().decode(
      File(directory, "$name.pem").readLines().filterNot {
        it.startsWith("-----")
      }.joinToString(""),
    )

  fun certificate(name: String): X509Certificate =
    CertificateFactory.getInstance(
      "X.509"
    ).generateCertificate(pem("$name-cert").inputStream()) as X509Certificate

  fun tlsContext(name: String): SSLContext {
    val key = KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(pem("$name-key")))
    val store = KeyStore.getInstance("PKCS12").apply {
      load(null)
      setKeyEntry("host", key, CharArray(0), arrayOf(certificate(name)))
    }
    val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
      init(store, CharArray(0))
    }
    return SSLContext.getInstance("TLS").apply { init(keys.keyManagers, null, null) }
  }
}

/** Text up to and including `terminator`, or null when the peer closed first. */
private fun readUntil(input: InputStream, terminator: String): String? {
  val text = StringBuilder()
  while (!text.endsWith(terminator)) {
    val byte = input.read()
    if (byte < 0) return null
    text.append(byte.toChar())
  }
  return text.toString()
}

private fun hasChunkedBody(head: String) = "transfer-encoding: chunked" in head.lowercase()

/** What an [Origin] route sends back, and whether the connection stays open for more requests. */
private class Script(val reply: String, val keepOpen: Boolean = false)

private val scripts = mapOf(
  "/chunked" to Script(
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" +
      "3\r\nabc\r\n3;ext=1\r\ndef\r\n0\r\nX-Trailer: done\r\n\r\n",
    keepOpen = true,
  ),
  "/interim" to Script(
    "HTTP/1.1 103 Early Hints\r\nLink: </a>; rel=preload\r\n\r\n" +
      "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nfinal",
    keepOpen = true,
  ),
  "/close" to Script("HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nbye"),
  "/until-close" to Script("HTTP/1.1 200 OK\r\n\r\nuntil-close body"),
  "/once" to Script("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nonce"),
  "/malformed-status" to Script("HTTP/1.1 abc\r\n\r\n"),
  "/malformed-head" to Script("HTTP/1.1 200 OK\r\nBad Name: x\r\n\r\n"),
  "/truncated" to Script("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\npart"),
  "/drop" to Script(""),
)

/**
 * A TLS 1.3 origin presenting one fixture key. Answers `/hello` with the Host it saw, `/echo` with
 * the request body, `/headers` with the request head, and after an upgrade on `/ws` echoes raw
 * bytes. Every other path plays one canned reply from [scripts]. Counts the request heads it
 * decrypted and the connections it accepted.
 */
class Origin(name: String) : AutoCloseable {
  private val server = (
    Fixtures.tlsContext(name).serverSocketFactory
      .createServerSocket(0, 50, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
    )
    .apply { enabledProtocols = arrayOf("TLSv1.3") }
  val port: Int = server.localPort

  @Volatile var requests = 0

  @Volatile var connections = 0

  init {
    thread(isDaemon = true) {
      while (!server.isClosed) {
        val socket = runCatching { server.accept() as SSLSocket }.getOrNull() ?: break
        connections += 1
        thread(isDaemon = true) {
          runCatching { serve(socket) }
          socket.close()
        }
      }
    }
  }

  private fun serve(socket: SSLSocket) {
    val input = socket.getInputStream()
    val output = socket.getOutputStream()
    var open = true
    while (open) {
      val head = readUntil(input, BLANK_LINE)
      open = head != null && respond(head, input, output)
    }
  }

  /** Answers one request. Returns whether the connection stays open. */
  private fun respond(head: String, input: InputStream, output: OutputStream): Boolean {
    requests += 1
    val path = head.substringAfter(' ').substringBefore(' ')
    val body = readBody(head, input)
    val script = scripts[path]
    return when {
      path == "/ws" -> {
        upgrade(input, output)
        false
      }
      script != null -> {
        write(output, script.reply.toByteArray())
        script.keepOpen
      }
      else -> {
        val payload = when (path) {
          "/echo" -> body
          "/headers" -> head.toByteArray()
          else -> "hello host=${hostOf(head)}".toByteArray()
        }
        val headOnly = head.startsWith("HEAD ")
        write(
          output,
          "HTTP/1.1 200 OK\r\nContent-Length: ${payload.size}\r\n\r\n".toByteArray() +
            if (headOnly) ByteArray(0) else payload,
        )
        true
      }
    }
  }

  private fun hostOf(head: String) = head.split(LINE_END).firstOrNull {
    it.startsWith("Host:", ignoreCase = true)
  }?.substringAfter(':')?.trim()

  private fun readBody(head: String, input: InputStream): ByteArray {
    val length = contentLength.find(head)?.groupValues?.get(1)?.toInt()
    return when {
      hasChunkedBody(head) -> readChunkedBody(input)
      length != null -> input.readNBytes(length)
      else -> ByteArray(0)
    }
  }

  private fun readChunkedBody(input: InputStream): ByteArray {
    val body = ByteArrayOutputStream()
    var size = chunkSizeOf(readUntil(input, LINE_END))
    while (size > 0) {
      body.write(input.readNBytes(size))
      input.readNBytes(LINE_END.length)
      size = chunkSizeOf(readUntil(input, LINE_END))
    }
    var trailer = readUntil(input, LINE_END)
    while (trailer != null && trailer != LINE_END) trailer = readUntil(input, LINE_END)
    return body.toByteArray()
  }

  private fun chunkSizeOf(line: String?) = line?.substringBefore(';')?.trim()?.toInt(16) ?: 0

  private fun upgrade(input: InputStream, output: OutputStream) {
    write(
      output,
      (
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: test\r\nConnection: Upgrade\r\n\r\n"
        ).toByteArray(),
    )
    val buffer = ByteArray(1024)
    var read = input.read(buffer)
    while (read > 0) {
      write(output, buffer.copyOf(read))
      read = input.read(buffer)
    }
  }

  private fun write(output: OutputStream, bytes: ByteArray) {
    output.write(bytes)
    output.flush()
  }

  override fun close() = server.close()
}

/** One response as the client read it. `body` is the bytes after the head, framing included. */
class Reply(val status: Int, val head: String, val body: String) {
  fun header(name: String): String? = head.split(LINE_END).drop(1).firstOrNull {
    it.startsWith("$name:", ignoreCase = true)
  }?.substringAfter(':')?.trim()
}

/** A plain client of the local forwarder, speaking HTTP/1.1 by hand. */
class LocalClient(port: Int) : AutoCloseable {
  private val socket = Socket().apply {
    soTimeout = DEFAULT_WAIT_MS
    connect(InetSocketAddress("127.0.0.1", port))
  }
  private val input = socket.getInputStream()
  val output = socket.getOutputStream()

  fun request(target: String, fields: String = ""): Pair<Int, String> {
    output.write("GET $target HTTP/1.1\r\nHost: 127.0.0.1\r\n$fields\r\n".toByteArray())
    output.flush()
    val head = StringBuilder()
    while (!head.endsWith("\r\n\r\n")) {
      val byte = input.read()
      if (byte < 0) break
      head.append(byte.toChar())
    }
    val status = head.split(' ').getOrNull(1)?.toIntOrNull() ?: -1
    val length =
      Regex(
        "Content-Length: (\\d+)",
        RegexOption.IGNORE_CASE
      ).find(head)?.groupValues?.get(1)?.toInt()
        ?: 0
    return status to String(input.readNBytes(length))
  }

  fun readExactly(count: Int): String = String(input.readNBytes(count))

  fun send(raw: String) {
    output.write(raw.toByteArray(Charsets.ISO_8859_1))
    output.flush()
  }

  /** Reads one response. A reply to HEAD, and a 1xx, 204 or 304, has no body. */
  fun readReply(headOnly: Boolean = false): Reply {
    val head = checkNotNull(readUntil(input, BLANK_LINE)) { "the forwarder closed before a head" }
    val status = head.substringAfter(' ').substringBefore(' ').toInt()
    val length = contentLength.find(head)?.groupValues?.get(1)?.toInt()
    val body = when {
      headOnly || status in 100..199 || status == 204 || status == 304 -> ""
      hasChunkedBody(head) -> readChunkedBody()
      length != null -> String(input.readNBytes(length))
      else -> String(input.readAllBytes())
    }
    return Reply(status, head, body)
  }

  private fun readChunkedBody(): String {
    val raw = StringBuilder()
    var size: Int
    do {
      val line = checkNotNull(readUntil(input, LINE_END))
      raw.append(line)
      size = line.substringBefore(';').trim().toInt(16)
      if (size > 0) raw.append(String(input.readNBytes(size + LINE_END.length)))
    } while (size > 0)
    do {
      val trailer = checkNotNull(readUntil(input, LINE_END))
      raw.append(trailer)
    } while (trailer != LINE_END)
    return raw.toString()
  }

  fun shutdownOutput() = socket.shutdownOutput()

  /**
   * True once the forwarder closed the connection, by an end of stream or a reset. False when
   * nothing arrives within [waitMs]: the forwarder keeps the connection open.
   */
  fun isClosedByPeer(waitMs: Int = CLOSE_WAIT_MS): Boolean {
    socket.soTimeout = waitMs
    return try {
      input.read() < 0
    } catch (_: SocketTimeoutException) {
      false
    } catch (_: IOException) {
      true
    } finally {
      socket.soTimeout = DEFAULT_WAIT_MS
    }
  }

  override fun close() = socket.close()
}
