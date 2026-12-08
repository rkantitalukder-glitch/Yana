package com.example.engine

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

object NativeHttpClient {
  private val sessionCookies = ConcurrentHashMap<String, MutableList<Cookie>>()

  private val sharedCookieJar =
    object : CookieJar {
      override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        if (cookies.isEmpty()) return
        val host = url.host
        val list = sessionCookies.getOrPut(host) { mutableListOf() }
        synchronized(list) {
          for (c in cookies) {
            list.removeAll { it.name == c.name && it.domain == c.domain && it.path == c.path }
            if (c.expiresAt > System.currentTimeMillis()) {
              list.add(c)
            }
          }
        }
      }

      override fun loadForRequest(url: HttpUrl): List<Cookie> {
        val now = System.currentTimeMillis()
        val matching = mutableListOf<Cookie>()
        for ((_, list) in sessionCookies) {
          synchronized(list) {
            list.removeAll { it.expiresAt <= now }
            for (c in list) {
              if (c.matches(url)) matching.add(c)
            }
          }
        }
        return matching
      }
    }

  val client: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .connectTimeout(20, TimeUnit.SECONDS)
      .readTimeout(35, TimeUnit.SECONDS)
      .writeTimeout(20, TimeUnit.SECONDS)
      .followRedirects(true)
      .followSslRedirects(true)
      .cookieJar(sharedCookieJar)
      .build()
  }

  data class FetchResponse(
    val status: Int,
    val statusText: String,
    val headers: Map<String, String>,
    val bodyText: String,
    val bodyBytes: ByteArray = ByteArray(0),
  )

  fun execute(
    url: String,
    method: String,
    headers: Map<String, String>,
    body: String,
  ): FetchResponse {
    val bodyBytes =
      if (method.equals("GET", ignoreCase = true) || method.equals("HEAD", ignoreCase = true)) {
        null
      } else {
        body.toByteArray(Charsets.UTF_8)
      }
    return executeBytes(url, method, headers, bodyBytes)
  }

  fun executeBytes(
    url: String,
    method: String,
    headers: Map<String, String>,
    bodyBytes: ByteArray?,
  ): FetchResponse {
    val builder = Request.Builder().url(url)
    for ((k, v) in headers) {
      if (
        k.isNotBlank() &&
          !k.equals("Accept-Encoding", ignoreCase = true) &&
          !k.equals("Host", ignoreCase = true) &&
          !k.equals("Content-Length", ignoreCase = true)
      ) {
        builder.header(k, v)
      }
    }

    val upper = method.uppercase()
    if (upper == "GET" || upper == "HEAD") {
      builder.method(upper, null)
    } else {
      val contentType =
        (headers["Content-Type"] ?: headers["content-type"] ?: "application/json")
          .toMediaTypeOrNull()
      val payload = bodyBytes ?: ByteArray(0)
      builder.method(upper, payload.toRequestBody(contentType))
    }

    client.newCall(builder.build()).execute().use { resp ->
      val respHeaders = LinkedHashMap<String, String>()
      for (name in resp.headers.names()) {
        respHeaders[name.lowercase()] = resp.header(name).orEmpty()
      }
      val rawBytes = resp.body?.bytes() ?: ByteArray(0)
      val ct = resp.header("Content-Type").orEmpty().lowercase()
      val isBinary =
        ct.contains("image/") ||
          ct.contains("audio/") ||
          ct.contains("video/") ||
          ct.contains("wasm") ||
          ct.contains("octet-stream")
      val text = if (isBinary) "" else rawBytes.toString(Charsets.UTF_8)
      return FetchResponse(
        status = resp.code,
        statusText = resp.message,
        headers = respHeaders,
        bodyText = text,
        bodyBytes = rawBytes,
      )
    }
  }
}
