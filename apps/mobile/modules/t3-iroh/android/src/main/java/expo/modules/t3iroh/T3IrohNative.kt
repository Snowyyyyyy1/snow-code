package expo.modules.t3iroh

import android.content.Context

// The JNI side of native/iroh-direct/src/ffi.rs. Strings are UTF-8 JSON.
internal object T3IrohNative {
  val loaded: Boolean = runCatching { System.loadLibrary("t3_iroh") }.isSuccess

  @JvmStatic external fun start(context: Context, config: String): String

  @JvmStatic external fun warm(id: Long)

  @JvmStatic external fun state(id: Long): String

  @JvmStatic external fun stop(id: Long)
}
