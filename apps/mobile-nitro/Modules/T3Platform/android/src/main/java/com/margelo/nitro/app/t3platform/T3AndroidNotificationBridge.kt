package com.margelo.nitro.app.t3platform

import android.content.Intent
import android.os.Bundle
import org.json.JSONObject

/**
 * Extracts canonical `{ environmentId, threadId, deepLink }` JSON from Android notification
 * tap Intents (both cold-start `onCreate` and warm-start `onNewIntent`) and FCM data maps.
 * Mirrors iOS `T3AppEvents.swift`'s notification response bridge for `rootNavigation`.
 */
object T3AndroidNotificationBridge {
  private fun String?.nonBlank(): String? = this?.trim()?.takeIf { it.isNotEmpty() }

  private fun parsePayloadObject(raw: String?): JSONObject? {
    val text = raw.nonBlank() ?: return null
    if (!text.startsWith("{")) return null
    val parsed = runCatching { JSONObject(text) }.getOrNull() ?: return null
    return normalizePayloadObject(parsed)
  }

  private fun normalizePayloadObject(source: JSONObject): JSONObject? {
    // Support nested `body` or `data` objects (common in FCM / push gateway envelopes).
    val nested =
      source.optJSONObject("body")
        ?: parsePayloadObject(source.optString("body"))
        ?: source.optJSONObject("data")
        ?: parsePayloadObject(source.optString("data"))

    val envId =
      source.optString("environmentId").nonBlank()
        ?: source.optString("environment_id").nonBlank()
        ?: nested?.optString("environmentId").nonBlank()
        ?: nested?.optString("environment_id").nonBlank()

    val threadId =
      source.optString("threadId").nonBlank()
        ?: source.optString("thread_id").nonBlank()
        ?: nested?.optString("threadId").nonBlank()
        ?: nested?.optString("thread_id").nonBlank()

    val deepLink =
      source.optString("deepLink").nonBlank()
        ?: source.optString("deep_link").nonBlank()
        ?: source.optString("alert_path").nonBlank()
        ?: source.optString("activity_path").nonBlank()
        ?: nested?.optString("deepLink").nonBlank()
        ?: nested?.optString("deep_link").nonBlank()
        ?: nested?.optString("alert_path").nonBlank()
        ?: nested?.optString("activity_path").nonBlank()

    if (envId == null && threadId == null && deepLink == null) return null
    return JSONObject().apply {
      if (envId != null) put("environmentId", envId)
      if (threadId != null) put("threadId", threadId)
      if (deepLink != null) put("deepLink", deepLink)
    }
  }

  fun extractBodyJson(data: Map<String, String>): JSONObject? {
    val fromBody = parsePayloadObject(data["body"])
    val fromData = parsePayloadObject(data["data"])

    val envId =
      data["environmentId"].nonBlank()
        ?: data["environment_id"].nonBlank()
        ?: fromBody?.optString("environmentId").nonBlank()
        ?: fromData?.optString("environmentId").nonBlank()

    val threadId =
      data["threadId"].nonBlank()
        ?: data["thread_id"].nonBlank()
        ?: fromBody?.optString("threadId").nonBlank()
        ?: fromData?.optString("threadId").nonBlank()

    val deepLink =
      data["deepLink"].nonBlank()
        ?: data["deep_link"].nonBlank()
        ?: data["alert_path"].nonBlank()
        ?: data["activity_path"].nonBlank()
        ?: fromBody?.optString("deepLink").nonBlank()
        ?: fromData?.optString("deepLink").nonBlank()

    if (envId == null && threadId == null && deepLink == null) return null
    return JSONObject().apply {
      if (envId != null) put("environmentId", envId)
      if (threadId != null) put("threadId", threadId)
      if (deepLink != null) put("deepLink", deepLink)
    }
  }

  private fun readStringExtra(extras: Bundle, key: String): String? =
    runCatching { extras.getString(key) }.getOrNull().nonBlank()

  fun extractNotificationBody(intent: Intent): String? {
    val explicit = intent.getStringExtra(HybridT3Platform.EXTRA_NOTIFICATION_BODY).nonBlank()
    if (explicit != null) {
      return parsePayloadObject(explicit)?.toString() ?: explicit
    }
    val extras = intent.extras ?: return null
    val fromBody = parsePayloadObject(readStringExtra(extras, "body"))
    val fromData = parsePayloadObject(readStringExtra(extras, "data"))

    val envId =
      readStringExtra(extras, "environmentId")
        ?: readStringExtra(extras, "environment_id")
        ?: fromBody?.optString("environmentId").nonBlank()
        ?: fromData?.optString("environmentId").nonBlank()

    val threadId =
      readStringExtra(extras, "threadId")
        ?: readStringExtra(extras, "thread_id")
        ?: fromBody?.optString("threadId").nonBlank()
        ?: fromData?.optString("threadId").nonBlank()

    val deepLink =
      readStringExtra(extras, "deepLink")
        ?: readStringExtra(extras, "deep_link")
        ?: readStringExtra(extras, "alert_path")
        ?: readStringExtra(extras, "activity_path")
        ?: fromBody?.optString("deepLink").nonBlank()
        ?: fromData?.optString("deepLink").nonBlank()

    if (envId == null && threadId == null && deepLink == null) return null
    return JSONObject().apply {
      if (envId != null) put("environmentId", envId)
      if (threadId != null) put("threadId", threadId)
      if (deepLink != null) put("deepLink", deepLink)
    }.toString()
  }
}
