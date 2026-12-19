package io.github.alexknight0.koreansrs.store

import io.github.alexknight0.koreansrs.net.DEFAULT_API
import java.net.URI
import java.net.URLDecoder

data class PairInfo(val token: String, val api: String)

object Pairing {
    private val tokenRe = Regex("mlm_[A-Za-z0-9_-]{8,200}")
    private val localHosts = setOf("10.0.2.2", "localhost", "127.0.0.1")

    /**
     * Reads either a link `korean-srs://pair?token=mlm_...&api=<url-encoded base>` or a pasted bare token.
     * [apiOverride] (the optional field on the Pair screen) wins over the link's api, which wins over the default.
     * Returns null when no valid token or no acceptable API URL is found.
     */
    fun parse(text: String, apiOverride: String? = null): PairInfo? {
        val t = text.trim()
        var token: String? = null
        var api: String? = null
        if (t.startsWith("korean-srs:", ignoreCase = true)) {
            val query = t.substringAfter('?', "").substringBefore('#')
            if (!t.substringBefore('?').lowercase().startsWith("korean-srs://pair")) return null
            for (part in query.split('&')) {
                val k = part.substringBefore('=')
                val v = runCatching { URLDecoder.decode(part.substringAfter('=', ""), "UTF-8") }.getOrNull() ?: continue
                if (k == "token") token = v else if (k == "api") api = v
            }
        } else token = t
        if (token == null || !tokenRe.matches(token)) return null
        val base = normalizeApi(apiOverride?.takeIf { it.isNotBlank() } ?: api?.takeIf { it.isNotBlank() } ?: DEFAULT_API) ?: return null
        return PairInfo(token, base)
    }

    /** https URLs, or http only for the emulator/localhost (and the release build refuses cleartext anyway). No path, no trailing slash. */
    fun normalizeApi(url: String): String? {
        val u = runCatching { URI(url.trim()) }.getOrNull() ?: return null
        val scheme = u.scheme?.lowercase() ?: return null
        val host = u.host ?: return null
        if (scheme != "https" && !(scheme == "http" && host in localHosts)) return null
        if (!u.rawUserInfo.isNullOrEmpty() || !u.path.isNullOrEmpty() && u.path != "/") return null
        return "$scheme://$host" + if (u.port != -1) ":${u.port}" else ""
    }
}
