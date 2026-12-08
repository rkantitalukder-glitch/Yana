package com.example

import android.content.Context
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import com.example.engine.TabRuntimeBridge
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class ExampleRobolectricTest {

  @Test
  fun `app name and bundled extension assets are present and served by WebViewAssetLoader`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    assertEquals("Meta Auto Pro", context.getString(R.string.app_name))

    val requiredAssets =
      listOf(
        "ext/background.js",
        "ext/helpers.js",
        "ext/mail.js",
        "ext/totp.js",
        "ext/xlsx.js",
        "ext/overlay.js",
        "ext/manifest.json",
        "ext/chrome_shim.js",
        "ext/worker.html",
        "ext/assets/selfie.jpg",
      )
    val loader = TabRuntimeBridge.buildAssetLoader(context)
    for (assetPath in requiredAssets) {
      context.assets.open(assetPath).use { stream ->
        assertTrue("Expected non-empty asset $assetPath", stream.available() > 0)
      }
      val url = Uri.parse("https://appassets.androidplatform.net/$assetPath")
      val response = loader.shouldInterceptRequest(url)
      assertNotNull("Expected WebViewAssetLoader response for $url", response)
      assertNotNull("Expected non-null stream for $url", response?.data)
      response?.data?.use { stream ->
        assertTrue("Expected non-empty WebViewAssetLoader stream for $url", stream.readBytes().isNotEmpty())
      }
    }
  }
}
