package io.github.alexknight0.koreansrs.session

import io.github.alexknight0.koreansrs.net.ApiError
import io.github.alexknight0.koreansrs.net.ErrorKind
import io.github.alexknight0.koreansrs.net.MalmunApi

/** ok = everything pending was sent; otherwise [error] says why (usually NETWORK) and nothing is lost. */
data class SyncResult(val ok: Boolean, val error: ApiError? = null)

/**
 * Sends the [Session]'s pending events (in order, [chunk] at a time) and then its word/sentence actions, and
 * refills the queue from the server. Only events the server answered for are removed, so a failure part-way
 * leaves the rest queued; resending is safe because event ids are idempotent on the server.
 * Call from the thread that owns the session; [onChange] runs after every state change (to persist it).
 * Auth errors (401/403) are thrown for the UI to handle.
 */
class SyncEngine(
    private val session: Session,
    private val api: MalmunApi,
    private val chunk: Int = 200,
    private val onChange: () -> Unit = {},
    /** What the server made of a word change from the popup (its state, a push-back). */
    private val onWordState: (io.github.alexknight0.koreansrs.model.StateResult) -> Unit = {},
) {
    suspend fun flush(): SyncResult {
        try {
            while (true) {
                val sent = session.pendingEvents(chunk)
                if (sent.isEmpty()) break
                val r = api.postReviews(sent)
                session.acknowledge(r, sent)
                onChange()
            }
            while (true) {
                val op = session.nextOp() ?: break
                try {
                    when (op.type) {
                        "bad" -> api.markBad(op.sentenceId!!)
                        "state" -> {
                            val r = api.setWordState(op.lemma!!, op.status!!, op.at)
                            session.dropOp()
                            onWordState(r)
                            onChange()
                            continue
                        }
                        else -> api.wordAction(op.lemma!!, if (op.type == "known") "known" else "suspend")
                    }
                } catch (e: ApiError) {
                    if (e.kind != ErrorKind.NOTFOUND) throw e // a word or sentence the server does not know is dropped
                }
                session.dropOp()
                onChange()
            }
            return SyncResult(true)
        } catch (e: ApiError) {
            if (e.isAuth) throw e
            onChange()
            return SyncResult(false, e)
        }
    }

    /** Flushes, then replaces the queue with a fresh batch (only if nothing is pending). */
    suspend fun refill(limit: Int = 30): SyncResult {
        val f = flush()
        if (!f.ok || session.pendingCount > 0) return SyncResult(false, f.error)
        return try {
            val b = api.getBatch(limit, session.mode.takeIf { it != "all" })
            // An answer given while the batch was on its way: the server did not know it, so this batch is stale (it could
            // bring the answered card back). Keep the queue; the next refill is current.
            if (session.pendingCount > 0) return SyncResult(false)
            session.replaceBatch(b)
            onChange()
            SyncResult(true)
        } catch (e: ApiError) {
            if (e.isAuth) throw e
            SyncResult(false, e)
        }
    }
}
