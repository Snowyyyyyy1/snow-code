package expo.modules.t3hostkey

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PinnedForwarderTest {
  private val forwarder = PinnedForwarder("mini.example", 8443, "tok")
  private val local = "http://127.0.0.1:0"

  private fun head(text: String) = HttpHead.parse(text.toByteArray(Charsets.ISO_8859_1))!!

  @Test
  fun stripsOnlyALeadingTokenSegment() {
    assertEquals("/", PinnedForwarder.strip("tok", "/tok"))
    assertEquals("/a/b?c", PinnedForwarder.strip("tok", "/tok/a/b?c"))
    assertEquals("/?c", PinnedForwarder.strip("tok", "/tok?c"))
    assertNull(PinnedForwarder.strip("tok", "/token/a"))
    assertNull(PinnedForwarder.strip("tok", "/a/tok"))
    assertNull(PinnedForwarder.strip("tok", "http://127.0.0.1/tok/a"))
  }

  @Test
  fun rewritesRequestsToThePinnedOrigin() {
    val rewritten = forwarder.rewriteRequest(
      head(
        "GET /tok/a?b HTTP/1.1\r\nHost: 127.0.0.1:0\r\nOrigin: $local\r\n" +
          "Referer: $local/tok/page\r\nExpect: 100-continue\r\n\r\n"
      ),
    )!!
    assertEquals("GET /a?b HTTP/1.1", rewritten.startLine)
    assertEquals("mini.example:8443", rewritten.value("Host"))
    assertEquals("https://mini.example:8443", rewritten.value("Origin"))
    assertEquals("https://mini.example:8443/page", rewritten.value("Referer"))
    assertNull(rewritten.value("Expect"))
    val foreign = forwarder.rewriteRequest(
      head("GET /tok/ HTTP/1.1\r\nOrigin: https://evil.example\r\n\r\n")
    )!!
    assertEquals("https://evil.example", foreign.value("Origin"))
  }

  @Test
  fun refusesRequestsThatCouldLeaveThePinnedOrigin() {
    for (line in listOf(
      "GET /a HTTP/1.1",
      "GET /tokx HTTP/1.1",
      "CONNECT /tok HTTP/1.1",
      "GET /tok//evil.example/ HTTP/1.1",
      "GET /tok/a\\b HTTP/1.1",
      "GET /tok/a HTTP/2",
      "GET /tok/a",
    )) {
      assertNull(line, forwarder.rewriteRequest(head("$line\r\n\r\n")))
    }
  }

  @Test
  fun keepsRedirectsBehindTheForwarder() {
    fun location(value: String) =
      forwarder.rewriteResponse(
        head("HTTP/1.1 302 Found\r\nLocation: $value\r\n\r\n"),
        "/dir/page"
      ).value("Location")
    assertEquals("$local/tok/dir/next", location("next"))
    assertEquals("$local/tok/x?y#z", location("/x?y#z"))
    assertEquals("$local/tok/x", location("https://mini.example:8443/x"))
    assertNull(location("https://evil.example/x"))
    assertNull(location("https://mini.example/x"))
    assertNull(location("http://mini.example:8443/x"))
    assertNull(location("https://user@mini.example:8443/x"))
    assertNull(location("http://[bad"))
    val cors = forwarder.rewriteResponse(
      head(
        "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: https://mini.example:8443\r\n" +
          "Referrer-Policy: unsafe-url\r\n\r\n"
      ),
      "/",
    )
    assertEquals(local, cors.value("Access-Control-Allow-Origin"))
    assertEquals("no-referrer", cors.value("Referrer-Policy"))
  }

  @Test
  fun refusesAmbiguousFraming() {
    fun framing(fields: String) = head("POST /tok/ HTTP/1.1\r\n$fields\r\n").requestFraming()
    assertEquals(Framing.None, framing(""))
    assertEquals(Framing.Length(5), framing("Content-Length: 5\r\n"))
    assertEquals(Framing.None, framing("Content-Length: 0\r\n"))
    assertEquals(Framing.Chunked, framing("Transfer-Encoding: chunked\r\n"))
    assertNull(framing("Transfer-Encoding: chunked\r\nContent-Length: 5\r\n"))
    assertNull(framing("Content-Length: 5\r\nContent-Length: 5\r\n"))
    assertNull(framing("Content-Length: +5\r\n"))
    assertNull(framing("Transfer-Encoding: gzip, chunked\r\n"))
    assertNull(HttpHead.parse("GET / HTTP/1.1\r\nBad Name: x\r\n\r\n".toByteArray()))
    assertNull(HttpHead.parse("GET / HTTP/1.1\r\nName: a\u0000b\r\n\r\n".toByteArray()))
    assertNull(HttpHead.parse("GET / HTTP/1.1\r\nno-colon\r\n\r\n".toByteArray()))

    assertEquals(
      Framing.None,
      head("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n").responseFraming("HEAD")
    )
    assertEquals(Framing.None, head("HTTP/1.1 204 No Content\r\n\r\n").responseFraming("GET"))
    assertEquals(
      Framing.Chunked,
      head("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n").responseFraming("GET")
    )
    assertEquals(Framing.UntilClose, head("HTTP/1.1 200 OK\r\n\r\n").responseFraming("GET"))

    assertEquals(26L, PinnedForwarder.chunkSize("1a\r\n".toByteArray()))
    assertEquals(26L, PinnedForwarder.chunkSize("1A;name=value\r\n".toByteArray()))
    assertNull(PinnedForwarder.chunkSize("0x1\r\n".toByteArray()))
    assertNull(PinnedForwarder.chunkSize("-1\r\n".toByteArray()))
    assertNull(PinnedForwarder.chunkSize("\r\n".toByteArray()))
    assertNull(PinnedForwarder.chunkSize("1000000000000000\r\n".toByteArray()))
  }

  @Test
  fun framesARequestOnlyWhenItsLengthIsUnambiguous() {
    fun framing(fields: String) = head("POST /tok/ HTTP/1.1\r\n$fields\r\n").requestFraming()
    assertEquals(Framing.Length(12), framing("content-length: 12\r\n"))
    assertEquals(Framing.Chunked, framing("transfer-encoding: Chunked\r\n"))
    assertNull(framing("Content-Length: \r\n"))
    assertNull(framing("Content-Length: 99999999999999999999\r\n"))
    assertNull(framing("Content-Length: 1 2\r\n"))
    assertNull(framing("Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n"))
    assertNull(framing("Transfer-Encoding: identity\r\n"))
  }

  @Test
  fun framesAResponseByItsStatusAndHeaders() {
    fun framing(startLine: String, fields: String = "", method: String = "GET") =
      head("$startLine\r\n$fields\r\n").responseFraming(method)
    val ok = "HTTP/1.1 200 OK"
    assertEquals(Framing.None, framing("HTTP/1.1 100 Continue"))
    assertEquals(Framing.None, framing("HTTP/1.1 304 Not Modified", "Content-Length: 9\r\n"))
    assertEquals(Framing.None, framing(ok, "Transfer-Encoding: chunked\r\n", "HEAD"))
    assertEquals(Framing.Chunked, framing(ok, "Transfer-Encoding: gzip, chunked\r\n"))
    assertEquals(
      Framing.Chunked,
      framing(ok, "Transfer-Encoding: chunked\r\nContent-Length: 5\r\n")
    )
    assertEquals(Framing.UntilClose, framing(ok, "Transfer-Encoding: chunked, gzip\r\n"))
    assertEquals(Framing.UntilClose, framing(ok, "Transfer-Encoding: gzip\r\n"))
    assertEquals(Framing.Length(7), framing(ok, "Content-Length: 7\r\n"))
    assertEquals(Framing.None, framing(ok, "Content-Length: 0\r\n"))
    assertEquals(Framing.UntilClose, framing(ok, "Content-Length: -1\r\n"))
    assertEquals(Framing.UntilClose, framing(ok, "Content-Length: many\r\n"))
    assertEquals(Framing.UntilClose, framing(ok))
    assertEquals(Framing.UntilClose, framing("garbage"))
    assertEquals(Framing.UntilClose, framing("HTTP/1.1 abc"))
  }

  @Test
  fun readsAHeadOnlyWhenEveryByteIsLegal() {
    fun parse(text: String) = HttpHead.parse(text.toByteArray(Charsets.ISO_8859_1))
    assertNull(parse("\r\n\r\n"))
    assertNull(parse("GET / HTTP/1.1\r\n: no-name\r\n\r\n"))
    assertNull(parse("GET / HTTP/1.1\r\nName: a\u007fb\r\n\r\n"))
    assertNull(parse("GET / HTTP/1.1\r\nNé: x\r\n\r\n"))
    assertNull(parse("GET / HTTP/1.1\r\nName: ok\r\nno-colon\r\n\r\n"))
    val legal = parse("GET / HTTP/1.1\r\nName: é\ta \t\r\nOther:x\r\n\r\n")!!
    assertEquals("é\ta", legal.value("name"))
    assertEquals("x", legal.value("OTHER"))
    assertEquals("GET / HTTP/1.1", legal.startLine)
  }

  @Test
  fun closesAfterTheMessageWhenAskedToOrWhenHttp10() {
    assertFalse(head("GET /a HTTP/1.1\r\n\r\n").closesConnection)
    assertFalse(head("GET /a HTTP/1.1\r\nConnection: keep-alive\r\n\r\n").closesConnection)
    assertTrue(head("GET /a HTTP/1.1\r\nConnection: keep-alive, Close\r\n\r\n").closesConnection)
    assertTrue(head("GET /a HTTP/1.0\r\n\r\n").closesConnection)
    assertTrue(head("HTTP/1.0 200 OK\r\n\r\n").closesConnection)
  }

  @Test
  fun readsAChunkSizeOnlyFromHexDigits() {
    fun size(line: String) = PinnedForwarder.chunkSize(line.toByteArray())
    assertEquals(0L, size("0\r\n"))
    assertEquals(1152921504606846975L, size("fffffffffffffff\r\n"))
    assertEquals(26L, size("  1a \r\n"))
    assertNull(size(";ext\r\n"))
    assertNull(size("1g\r\n"))
    assertNull(size("1 a\r\n"))
    assertNull(size("+1\r\n"))
  }

  @Test
  fun leavesForeignRefererAndOriginAlone() {
    val foreign = forwarder.rewriteRequest(
      head("GET /tok/ HTTP/1.0\r\nReferer: https://evil.example/a\r\n\r\n")
    )!!
    assertEquals("GET / HTTP/1.0", foreign.startLine)
    assertEquals("https://evil.example/a", foreign.value("Referer"))
    assertEquals("mini.example:8443", foreign.value("Host"))
    val outsideToken = forwarder.rewriteRequest(
      head("GET /tok/ HTTP/1.1\r\nReferer: $local/other/page\r\n\r\n")
    )!!
    assertEquals("https://mini.example:8443/other/page", outsideToken.value("Referer"))
  }

  @Test
  fun refusesRedirectsWithCredentialsOrAnotherPort() {
    fun location(value: String) =
      forwarder.rewriteResponse(head("HTTP/1.1 302 Found\r\nLocation: $value\r\n\r\n"), "/").value(
        "Location"
      )
    assertEquals("$local/tok/x", location("//mini.example:8443/x"))
    assertNull(location("https://:secret@mini.example:8443/x"))
    assertNull(location("https://mini.example:9443/x"))
    assertEquals(
      "*",
      forwarder.rewriteResponse(
        head("HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\n\r\n"),
        "/"
      )
        .value("Access-Control-Allow-Origin")
    )
  }

  @Test
  fun forwardsToTheHostThatHoldsThePinnedKey() {
    Origin("pinned-host").use { origin ->
      HostKeyPins.trust("127.0.0.1", origin.port, PINNED_PIN)
      val live = PinnedForwarder("127.0.0.1", origin.port, "tok")
      val port = live.ensureListening()
      try {
        LocalClient(port).use { client ->
          assertEquals(200 to "hello host=127.0.0.1:${origin.port}", client.request("/tok/hello"))
          assertEquals(
            "a kept-alive client reuses the upstream",
            200,
            client.request("/tok/hello").first
          )
        }
        LocalClient(port).use { client -> assertEquals(403, client.request("/hello").first) }
        LocalClient(port).use { client ->
          assertEquals(
            101,
            client.request("/tok/ws", "Upgrade: test\r\nConnection: Upgrade\r\n").first
          )
          client.output.write("after upgrade".toByteArray())
          client.output.flush()
          assertEquals("after upgrade", client.readExactly("after upgrade".length))
        }
        assertEquals("the tokenless request never reached the host", 3, origin.requests)
      } finally {
        live.stop()
      }
    }
  }

  @Test
  fun refusesAnImpostorBeforeSendingItARequest() {
    Origin("other-host").use { impostor ->
      HostKeyPins.trust("127.0.0.1", impostor.port, PINNED_PIN)
      val live = PinnedForwarder("127.0.0.1", impostor.port, "tok")
      val port = live.ensureListening()
      try {
        LocalClient(port).use { client ->
          assertEquals(502 to "host key mismatch", client.request("/tok/hello"))
        }
        assertTrue(HostKeyPins.hasMismatch("127.0.0.1", impostor.port))
        LocalClient(port).use { client -> assertEquals(502, client.request("/tok/hello").first) }
        assertEquals(0, impostor.requests)
        assertEquals("a refused origin is not dialed again", 1, impostor.connections)
      } finally {
        live.stop()
      }
    }
  }
}
