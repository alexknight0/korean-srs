package io.github.alexknight0.koreansrs.store

import io.github.alexknight0.koreansrs.model.MalmunJson
import io.github.alexknight0.koreansrs.session.SessionState
import kotlinx.serialization.Serializable
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/** The paired device: the token is secret (never logged or sent anywhere but [api]). [slow] is the slow-replay toggle and [mode] which cards to study (all, spelling or listening). */
@Serializable
data class Device(val token: String, val api: String, val slow: Boolean = false, val mode: String = "all")

/**
 * JSON files in [dir] (the app's filesDir): `state.json` (queue, pending events, ops, undo history) and `device.json`.
 * Each write goes to a temp file that is then moved over the old one, so a crash never leaves half a file.
 * Unreadable files are treated as absent.
 */
class OfflineStore(private val dir: File) {
    init { dir.mkdirs() }

    private fun atomicWrite(name: String, text: String) {
        val tmp = File(dir, "$name.tmp")
        tmp.writeText(text)
        try {
            Files.move(tmp.toPath(), File(dir, name).toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } catch (e: java.nio.file.AtomicMoveNotSupportedException) {
            Files.move(tmp.toPath(), File(dir, name).toPath(), StandardCopyOption.REPLACE_EXISTING)
        }
    }

    private fun read(name: String): String? = File(dir, name).takeIf { it.isFile }?.let { runCatching { it.readText() }.getOrNull() }

    fun saveState(s: SessionState) = atomicWrite("state.json", MalmunJson.encodeToString(SessionState.serializer(), s))

    fun loadState(): SessionState =
        read("state.json")?.let { runCatching { MalmunJson.decodeFromString(SessionState.serializer(), it) }.getOrNull() } ?: SessionState()

    fun saveDevice(d: Device) = atomicWrite("device.json", MalmunJson.encodeToString(Device.serializer(), d))

    fun loadDevice(): Device? =
        read("device.json")?.let { runCatching { MalmunJson.decodeFromString(Device.serializer(), it) }.getOrNull() }

    fun saveChats(chats: List<io.github.alexknight0.koreansrs.ChatConv>) =
        atomicWrite("chats.json", MalmunJson.encodeToString(kotlinx.serialization.builtins.ListSerializer(io.github.alexknight0.koreansrs.ChatConv.serializer()), chats))

    fun loadChats(): List<io.github.alexknight0.koreansrs.ChatConv> =
        read("chats.json")?.let { runCatching { MalmunJson.decodeFromString(kotlinx.serialization.builtins.ListSerializer(io.github.alexknight0.koreansrs.ChatConv.serializer()), it) }.getOrNull() }
            ?.map { it.copy(streaming = false) } ?: emptyList()

    fun saveWords(w: io.github.alexknight0.koreansrs.model.WordsPage) =
        atomicWrite("words.json", MalmunJson.encodeToString(io.github.alexknight0.koreansrs.model.WordsPage.serializer(), w))

    fun loadWords(): io.github.alexknight0.koreansrs.model.WordsPage? =
        read("words.json")?.let { runCatching { MalmunJson.decodeFromString(io.github.alexknight0.koreansrs.model.WordsPage.serializer(), it) }.getOrNull() }

    /** Unpair: forgets the token and everything queued. */
    fun clear() {
        File(dir, "state.json").delete()
        File(dir, "device.json").delete()
        File(dir, "chats.json").delete()
        File(dir, "words.json").delete()
    }
}
