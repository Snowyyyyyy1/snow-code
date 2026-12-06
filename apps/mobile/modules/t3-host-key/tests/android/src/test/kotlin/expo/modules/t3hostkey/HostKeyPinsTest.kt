package expo.modules.t3hostkey

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HostKeyPinsTest {
  @Test
  fun pinsTheSubjectPublicKeyInfoLikeTheHost() {
    assertEquals(PINNED_PIN, HostKeyPins.pinOf(Fixtures.certificate("pinned-host")))
    assertEquals(OTHER_PIN, HostKeyPins.pinOf(Fixtures.certificate("other-host")))
  }

  @Test
  fun judgesEachOriginByItsPinAndLatchesARefusal() {
    val pinned = Fixtures.certificate("pinned-host")
    val other = Fixtures.certificate("other-host")
    val host = "verdict.example"
    assertEquals(HostKeyPins.Verdict.UNPINNED, HostKeyPins.verdict(host, 443, other))
    assertFalse("an unpinned origin has nothing to refuse", HostKeyPins.hasMismatch(host, 443))

    assertTrue(HostKeyPins.trust("Verdict.Example", 443, PINNED_PIN))
    assertEquals(HostKeyPins.Verdict.ACCEPTED, HostKeyPins.verdict(host, 443, pinned))
    assertEquals(HostKeyPins.Verdict.UNPINNED, HostKeyPins.verdict(host, 8443, other))

    assertEquals(HostKeyPins.Verdict.REFUSED, HostKeyPins.verdict(host, 443, other))
    assertTrue(HostKeyPins.hasMismatch(host, 443))
    assertEquals(HostKeyPins.Verdict.REFUSED, HostKeyPins.verdict(host, 443, pinned))
    assertEquals(HostKeyPins.Verdict.REFUSED, HostKeyPins.verdict(host, 443, null))

    assertFalse("the same pin is not a change", HostKeyPins.trust(host, 443, PINNED_PIN))
    assertFalse("trusting again clears the latch", HostKeyPins.hasMismatch(host, 443))
    assertEquals(HostKeyPins.Verdict.ACCEPTED, HostKeyPins.verdict(host, 443, pinned))
  }

  @Test
  fun refusesAChainWithoutALeaf() {
    HostKeyPins.trust("bare.example", 443, PINNED_PIN)
    assertEquals(HostKeyPins.Verdict.REFUSED, HostKeyPins.verdict("bare.example", 443, null))
    assertTrue(HostKeyPins.hasMismatch("bare.example", 443))
  }
}
