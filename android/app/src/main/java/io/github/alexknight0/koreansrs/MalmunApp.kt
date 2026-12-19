package io.github.alexknight0.koreansrs

import android.app.Application
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

/** Holds the [Controller] so study state outlives Activity recreation (rotation, theme change). */
class MalmunApp : Application() {
    lateinit var controller: Controller
        private set

    override fun onCreate() {
        super.onCreate()
        controller = Controller(this, CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate))
    }
}
