package expo.modules.t3hostkey

import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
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

/**
 * A TLS 1.3 origin presenting one fixture key. Answers `/hello` with the Host it saw, and after
 * an upgrade on `/ws` echoes raw bytes. Counts every request head it decrypted.
 */
class Origin(name: String) : AutoCloseable {
  private val server = (
    Fixtures.tlsContext(name).serverSocketFactory
      .createServerSocket(0, 50, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
    )
    .apply { enabledProtocols = arrayOf("TLSv1.3") }
  val port: Int = server.localPort

  @Volatile var requests = 0

  init {
    thread(isDaemon = true) {
      while (!server.isClosed) {
        val socket = runCatching { server.accept() as SSLSocket }.getOrNull() ?: break
        thread(isDaemon = true) {
          runCatching { serve(socket) }
          socket.close()
        }
      }
    }
  }

  @Suppress("NestedBlockDepth")
  private fun serve(socket: SSLSocket) {
    val input = socket.getInputStream()
    val output = socket.getOutputStream()
    while (true) {
      val head = readHead(input) ?: return
      requests += 1
      val lines = head.split("\r\n")
      val path = lines.first().split(' ')[1]
      val hostHeader = lines.firstOrNull {
        it.startsWith("Host:", ignoreCase = true)
      }?.substringAfter(':')?.trim()
      if (path == "/ws") {
        output.write(
          (
            "HTTP/1.1 101 Switching Protocols\r\n" +
              "Upgrade: test\r\nConnection: Upgrade\r\n\r\n"
            ).toByteArray()
        )
        output.flush()
        val buffer = ByteArray(1024)
        while (true) {
          val read = input.read(buffer)
          if (read <= 0) return
          output.write(buffer, 0, read)
          output.flush()
        }
      }
      val body = "hello host=$hostHeader".toByteArray()
      output.write("HTTP/1.1 200 OK\r\nContent-Length: ${body.size}\r\n\r\n".toByteArray() + body)
      output.flush()
    }
  }

  private fun readHead(input: java.io.InputStream): String? {
    val bytes = StringBuilder()
    while (!bytes.endsWith("\r\n\r\n")) {
      val byte = input.read()
      if (byte < 0) return null
      bytes.append(byte.toChar())
    }
    return bytes.toString()
  }

  override fun close() = server.close()
}

/** A plain client of the local forwarder, speaking HTTP/1.1 by hand. */
class LocalClient(port: Int) : AutoCloseable {
  private val socket = Socket().apply {
    soTimeout = 10_000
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

  override fun close() = socket.close()
}
