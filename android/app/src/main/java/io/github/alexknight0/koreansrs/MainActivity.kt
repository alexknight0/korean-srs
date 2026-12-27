package io.github.alexknight0.koreansrs

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import io.github.alexknight0.koreansrs.ui.MalmunRoot
import io.github.alexknight0.koreansrs.ui.MalmunTheme

class MainActivity : ComponentActivity() {
    private val controller get() = (application as MalmunApp).controller

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent { MalmunTheme { MalmunRoot(controller) } }
        if (savedInstanceState == null) {
            if (!handleLink(intent)) controller.onOpen()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!handleLink(intent)) controller.onOpen()
    }

    override fun onStop() {
        super.onStop()
        controller.onBackground()
    }

    /** korean-srs://pair?token=...&api=... pairs the phone. */
    private fun handleLink(i: Intent?): Boolean {
        val data = i?.data ?: return false
        if (i.action != Intent.ACTION_VIEW || data.scheme != "korean-srs") return false
        controller.pair(data.toString())
        i.data = null // handled; a rotation must not pair again
        return true
    }
}
