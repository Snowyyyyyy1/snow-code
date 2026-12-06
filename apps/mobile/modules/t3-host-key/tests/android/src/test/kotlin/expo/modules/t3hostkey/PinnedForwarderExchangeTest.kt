package expo.modules.t3hostkey

import java.net.Socket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val EXTRA_CLIENT_WAIT_MS = 3_000

/** Each test drives a live forwarder against a TLS origin that holds the pinned host key. */
class PinnedForwarderExchangeTest {
  private fun forwarding(
    makeForwarder: (Int) -> PinnedForwarder = { PinnedForwarder("127.0.0.1", it, "tok") },
    check: (Origin, Int) -> Unit
  ) {
    Origin("pinned-host").use { origin ->
      HostKeyPins.trust("127.0.0.1", origin.port, PINNED_PIN)
      val live = makeForwarder(origin.port)
      try {
        check(origin, live.ensureListening())
      } finally {
        live.stop()
      }
    }
  }

  private fun get(path: String, fields: String = "") =
    "GET $path HTTP/1.1\r\nHost: 127.0.0.1\r\n$fields\r\n"

  private fun LocalClient.replyTo(raw: String, headOnly: Boolean = false): Reply {
    send(raw)
    return readReply(headOnly)
  }

  @Test
  fun answers403ToRequestsItCannotRewrite() = forwarding { origin, port ->
    LocalClient(port).use { client ->
      val reply = client.replyTo("GET /tok/ HTTP/1.1\r\nBad Name: x\r\n\r\n")
      assertEquals(403, reply.status)
      assertEquals("close", reply.header("Connection"))
      assertTrue(client.isClosedByPeer())
    }
    LocalClient(port).use { client ->
      assertEquals(403, client.replyTo(get("/tok//evil.example/")).status)
    }
    assertEquals(0, origin.requests)
  }

  @Test
  fun answers400ToAmbiguousRequestFraming() = forwarding { origin, port ->
    LocalClient(port).use { client ->
      val reply = client.replyTo(
        "POST /tok/echo HTTP/1.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\n"
      )
      assertEquals(400, reply.status)
      assertTrue(client.isClosedByPeer())
    }
    assertEquals(0, origin.requests)
  }

  @Test
  fun relaysRequestBodiesByTheirFraming() = forwarding { origin, port ->
    fun post(framing: String, body: String) =
      "POST /tok/echo HTTP/1.1\r\nHost: 127.0.0.1\r\n$framing\r\n\r\n$body"
    LocalClient(port).use { client ->
      assertEquals("hello", client.replyTo(post("Content-Length: 5", "hello")).body)
      val withTrailer = "5;x=y\r\nhello\r\n6\r\n world\r\n0\r\nTrailer: v\r\n\r\n"
      assertEquals(
        "hello world",
        client.replyTo(post("Transfer-Encoding: chunked", withTrailer)).body
      )
      val plain = "3\r\nabc\r\n0\r\n\r\n"
      assertEquals("abc", client.replyTo(post("Transfer-Encoding: chunked", plain)).body)
      assertEquals("", client.replyTo(post("Content-Length: 0", "")).body)
    }
    assertEquals(4, origin.requests)
    assertEquals("one kept-alive upstream carried them all", 1, origin.connections)
  }

  @Test
  fun relaysChunkedResponsesByteForByte() = forwarding { _, port ->
    LocalClient(port).use { client ->
      val reply = client.replyTo(get("/tok/chunked"))
      assertEquals("3\r\nabc\r\n3;ext=1\r\ndef\r\n0\r\nX-Trailer: done\r\n\r\n", reply.body)
      assertEquals(200, client.replyTo(get("/tok/hello")).status)
    }
  }

  @Test
  fun relaysInterimResponsesBeforeTheFinalOne() = forwarding { _, port ->
    LocalClient(port).use { client ->
      client.send(get("/tok/interim"))
      val early = client.readReply()
      assertEquals(103, early.status)
      assertEquals("</a>; rel=preload", early.header("Link"))
      val final = client.readReply()
      assertEquals(200, final.status)
      assertEquals("final", final.body)
      assertEquals(200, client.replyTo(get("/tok/hello")).status)
    }
  }

  @Test
  fun readsUntilCloseWhenNothingDelimitsTheBody() = forwarding { _, port ->
    LocalClient(port).use { client ->
      val reply = client.replyTo(get("/tok/until-close"))
      assertEquals("until-close body", reply.body)
      assertTrue("the client cannot send another request", client.isClosedByPeer())
    }
  }

  @Test
  fun answersHeadWithoutWaitingForABody() = forwarding { _, port ->
    LocalClient(port).use { client ->
      val reply = client.replyTo("HEAD /tok/hello HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", true)
      assertEquals(200, reply.status)
      assertNotNull(reply.header("Content-Length"))
      assertTrue(client.replyTo(get("/tok/hello")).body.startsWith("hello host="))
    }
  }

  @Test
  fun answers100ContinueBeforeTheHostSeesTheBody() = forwarding { origin, port ->
    LocalClient(port).use { client ->
      client.send(
        "POST /tok/headers HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\n" +
          "Expect: 100-continue\r\n\r\n"
      )
      assertEquals(100, client.readReply().status)
      client.send("ping")
      val reply = client.readReply()
      assertEquals(200, reply.status)
      assertFalse("Expect stays behind", reply.body.contains("Expect", ignoreCase = true))
      assertTrue(reply.body.contains("Host: 127.0.0.1:${origin.port}"))
    }
  }

  @Test
  fun closesAfterTheMessageWhenEitherSideAsksToClose() = forwarding { origin, port ->
    LocalClient(port).use { client ->
      assertEquals(200, client.replyTo(get("/tok/hello", "Connection: close\r\n")).status)
      assertTrue(client.isClosedByPeer())
    }
    LocalClient(port).use { client ->
      assertEquals(200, client.replyTo("GET /tok/hello HTTP/1.0\r\n\r\n").status)
      assertTrue(client.isClosedByPeer())
    }
    LocalClient(port).use { client ->
      assertEquals(200, client.replyTo(get("/tok/hello")).status)
      assertEquals(200, client.replyTo(get("/tok/hello")).status)
      assertEquals(1, origin.connections)
      assertEquals("bye", client.replyTo(get("/tok/close")).body)
      val echo = client.replyTo(
        "POST /tok/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\n\r\nping"
      )
      assertEquals("an upstream that said close is not pooled", "ping", echo.body)
      assertEquals(2, origin.connections)
    }
  }

  @Test
  fun replaysABodylessGetOnAFreshConnectionWhenAPooledOneDied() = forwarding { origin, port ->
    LocalClient(port).use { client ->
      assertEquals("once", client.replyTo(get("/tok/once")).body)
      assertEquals(200, client.replyTo(get("/tok/hello")).status)
    }
    assertEquals(2, origin.connections)
    assertEquals(2, origin.requests)
  }

  @Test
  fun neverReplaysAPostOnAFreshConnection() = forwarding { origin, port ->
    for (body in listOf("Content-Length: 4\r\n\r\nping", "Content-Length: 0\r\n\r\n")) {
      LocalClient(port).use { client ->
        assertEquals("once", client.replyTo(get("/tok/once")).body)
        val reply = client.replyTo("POST /tok/echo HTTP/1.1\r\nHost: 127.0.0.1\r\n$body")
        assertEquals(body, 502, reply.status)
        assertTrue(client.isClosedByPeer())
      }
    }
    assertEquals("each POST failed on the one pooled upstream", 2, origin.connections)
  }

  @Test
  fun answers502WhenTheUpstreamMisbehaves() = forwarding { _, port ->
    for (path in listOf("/malformed-status", "/malformed-head", "/drop")) {
      LocalClient(port).use { client ->
        val reply = client.replyTo(get("/tok$path"))
        assertEquals(path, 502, reply.status)
        assertEquals(path, "", reply.body)
        assertTrue(path, client.isClosedByPeer())
      }
    }
  }

  @Test
  fun closesTheClientWhenTheUpstreamBodyEndsEarly() = forwarding { _, port ->
    LocalClient(port).use { client ->
      val reply = client.replyTo(get("/tok/truncated"))
      assertEquals(200, reply.status)
      assertEquals("part", reply.body)
      assertTrue(client.isClosedByPeer())
    }
  }

  @Test
  fun answers502WhenTheClientBodyIsMalformedOrEndsEarly() = forwarding { _, port ->
    LocalClient(port).use { client ->
      val reply = client.replyTo(
        "POST /tok/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n"
      )
      assertEquals(502, reply.status)
    }
    LocalClient(port).use { client ->
      client.send("POST /tok/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\n\r\npart")
      client.shutdownOutput()
      assertEquals(502, client.readReply().status)
    }
  }

  @Test
  fun dropsClientsThatSendAnOversizedOrTruncatedHead() = forwarding { origin, port ->
    LocalClient(port).use { client ->
      client.send("GET /tok/" + "a".repeat(70_000))
      assertTrue(client.isClosedByPeer())
    }
    LocalClient(port).use { client ->
      client.send("GET /tok/ HTTP/1.1\r\nHo")
      client.shutdownOutput()
      assertTrue(client.isClosedByPeer())
    }
    LocalClient(port).use { client ->
      client.shutdownOutput()
      assertTrue(client.isClosedByPeer())
    }
    assertEquals(0, origin.requests)
  }

  @Test
  fun dropsClientsThatStallInsideTheHead() = forwarding(
    { PinnedForwarder("127.0.0.1", it, "tok", requestHeadTimeoutMs = 150) },
  ) { origin, port ->
    LocalClient(port).use { client ->
      client.send("GET /tok/ HTTP/1.1\r\nHo")
      assertTrue(client.isClosedByPeer())
    }
    assertEquals(0, origin.requests)
  }

  @Test
  fun givesTheBodyNoHeadDeadline() = forwarding(
    { PinnedForwarder("127.0.0.1", it, "tok", requestHeadTimeoutMs = 200) },
  ) { _, port ->
    LocalClient(port).use { client ->
      client.send(
        "POST /tok/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\n" +
          "Expect: 100-continue\r\n\r\n"
      )
      assertEquals(100, client.readReply().status)
      assertFalse("the head deadline is over", client.isClosedByPeer(waitMs = 600))
      client.send("ping")
      assertEquals("ping", client.readReply().body)
    }
  }

  @Test
  fun refusesTheSixtyFifthClient() = forwarding { _, port ->
    val admitted = List(64) { Socket("127.0.0.1", port) }
    try {
      Socket("127.0.0.1", port).use { extra ->
        extra.soTimeout = EXTRA_CLIENT_WAIT_MS
        assertTrue(extra.getInputStream().read() < 0)
      }
    } finally {
      admitted.forEach(Socket::close)
    }
  }

  @Test
  fun retiresPooledUpstreamsWhenThePinChanges() = forwarding { origin, port ->
    LocalClient(port).use { client ->
      assertEquals(200, client.replyTo(get("/tok/hello")).status)
      HostKeyPins.trust("127.0.0.1", origin.port, OTHER_PIN)
      val reply = client.replyTo(get("/tok/hello"))
      assertEquals(502, reply.status)
      assertEquals("host key mismatch", reply.body)
    }
    assertEquals(1, origin.requests)
  }
}
