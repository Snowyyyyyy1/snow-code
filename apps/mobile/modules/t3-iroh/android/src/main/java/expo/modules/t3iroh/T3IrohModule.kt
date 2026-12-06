package expo.modules.t3iroh

import android.net.ConnectivityManager
import android.net.Uri
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3IrohModule : Module() {
  override fun definition() =
    ModuleDefinition {
      Name("T3Iroh")

      Function("isAvailable") { T3IrohNative.loaded }

      // Binds a loopback forwarder and starts dialing. Returns {"id","port"} or {"error"}.
      AsyncFunction("start") { config: String ->
        val context = appContext.reactContext?.applicationContext
        if (!T3IrohNative.loaded || context == null) {
          """{"error":"unavailable"}"""
        } else {
          T3IrohNative.start(context, config)
        }
      }

      Function("warm") { id: Int -> if (T3IrohNative.loaded) T3IrohNative.warm(id.toLong()) }

      Function("state") { id: Int ->
        if (T3IrohNative.loaded) {
          T3IrohNative.state(id.toLong())
        } else {
          """{"connected":false,"direct":false,"rttMs":0,"stopped":true}"""
        }
      }

      Function("stop") { id: Int -> if (T3IrohNative.loaded) T3IrohNative.stop(id.toLong()) }

      // The HTTP proxy of the active network, for the relay connection, or null when none is set.
      Function("systemProxy") {
        val connectivity =
          appContext.reactContext?.getSystemService(ConnectivityManager::class.java)
        val proxy = connectivity?.defaultProxy
        if (proxy == null || proxy.host.isNullOrEmpty() || proxy.pacFileUrl != Uri.EMPTY) {
          null
        } else {
          val host = if (proxy.host.contains(':')) "[${proxy.host}]" else proxy.host
          "http://$host:${proxy.port}"
        }
      }
    }
}
