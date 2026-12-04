package expo.modules.t3hostkey

import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSession
import javax.net.ssl.X509TrustManager

/**
 * [INPUT]: Paired origins and the leaf certificates seen by native TLS.
 * [OUTPUT]: Per-origin pins, mismatch state and a pinned trust manager.
 * [POS]: Shared TLS identity policy for Android HTTP forwarding and RPC sockets.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
object HostKeyPins {
  enum class Verdict { UNPINNED, ACCEPTED, REFUSED }

  private val pins = HashMap<String, String>()
  private val mismatched = HashSet<String>()

  /** Replaces the pin for an origin and returns whether it changed. A new pin clears the mismatch seen under the old one. */
  @Synchronized
  fun trust(host: String, port: Int, pin: String): Boolean {
    val key = key(host, port)
    mismatched.remove(key)
    if (pins[key] == pin) return false
    pins[key] = pin
    return true
  }

  /** True after a handshake with this origin showed another key than its pin. */
  @Synchronized
  fun hasMismatch(host: String, port: Int): Boolean = key(host, port) in mismatched

  @Synchronized
  fun pin(host: String, port: Int): String? = pins[key(host, port)]

  /** Judges the leaf of a server's chain for `host:port` and records a refusal. */
  @Synchronized
  fun verdict(host: String, port: Int, leaf: X509Certificate?): Verdict {
    val key = key(host, port)
    val expected = pins[key] ?: return Verdict.UNPINNED
    if (key in mismatched) return Verdict.REFUSED
    if (leaf != null && pinOf(leaf) == expected) return Verdict.ACCEPTED
    mismatched.add(key)
    return Verdict.REFUSED
  }

  /** `sha256/` plus unpadded base64url of SHA-256 over the certificate's DER SubjectPublicKeyInfo. */
  fun pinOf(certificate: X509Certificate): String =
    "sha256/" + base64Url(MessageDigest.getInstance("SHA-256").digest(certificate.publicKey.encoded))

  private fun key(host: String, port: Int) = "${host.lowercase()}:$port"

  // java.util.Base64 needs API 26; the app supports 24.
  private fun base64Url(bytes: ByteArray): String {
    val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    val out = StringBuilder()
    var index = 0
    while (index < bytes.size) {
      val chunk = minOf(3, bytes.size - index)
      var bits = 0
      for (offset in 0 until 3) {
        bits = bits shl 8 or (if (offset < chunk) bytes[index + offset].toInt() and 0xFF else 0)
      }
      for (sextet in 0..chunk) out.append(alphabet[bits shr (18 - 6 * sextet) and 0x3F])
      index += 3
    }
    return out.toString()
  }
}

class HostKeyMismatchException(host: String, port: Int) :
  CertificateException("The host key of $host:$port does not match its pin")

/** This TLS context can only authenticate the origin it was built for. */
internal class PinnedTrustManager(private val host: String, private val port: Int) : X509TrustManager {
  override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
    requireKey(chain.firstOrNull())
  }

  override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
    throw CertificateException("Client certificates are not accepted")
  }

  override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

  fun socketFactory() = SSLContext.getInstance("TLS").apply {
    init(null, arrayOf(this@PinnedTrustManager), null)
  }.socketFactory

  fun accepts(session: SSLSession): Boolean =
    HostKeyPins.verdict(host, port, session.peerCertificates.firstOrNull() as? X509Certificate) ==
      HostKeyPins.Verdict.ACCEPTED

  private fun requireKey(leaf: X509Certificate?) {
    if (HostKeyPins.verdict(host, port, leaf) != HostKeyPins.Verdict.ACCEPTED) {
      throw HostKeyMismatchException(host, port)
    }
  }
}
