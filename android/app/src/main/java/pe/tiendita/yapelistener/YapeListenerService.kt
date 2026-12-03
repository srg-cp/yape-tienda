package pe.tiendita.yapelistener

import android.app.Notification
import android.os.Handler
import android.os.Looper
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Escucha las notificaciones del sistema. Solo reenvía las de Yape (o los paquetes
 * configurados) tal cual llegan: título, texto y hora. El servidor las interpreta.
 *
 * Mientras este servicio está activo envía un "latido" cada 60 s. Si el servicio
 * muere, el servidor deja de recibir latidos y la tienda pausa los pagos Yape:
 * así nadie paga sin que el sistema se entere.
 */
class YapeListenerService : NotificationListenerService() {

    private val handler = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private var connected = false

    private val heartbeat = object : Runnable {
        override fun run() {
            if (!connected) return
            sendHeartbeat()
            handler.postDelayed(this, HEARTBEAT_MS)
        }
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        connected = true
        val prefs = Prefs(this)
        prefs.log("● escucha activa")
        handler.removeCallbacks(heartbeat)
        handler.post(heartbeat)
        // Reenvía las notificaciones de Yape que sigan visibles (por si llegaron
        // mientras el servicio estaba caído). El servidor descarta duplicados.
        try {
            activeNotifications?.forEach { forward(it, prefs) }
        } catch (_: Exception) { }
    }

    override fun onListenerDisconnected() {
        connected = false
        handler.removeCallbacks(heartbeat)
        Prefs(this).log("○ escucha desconectada")
        super.onListenerDisconnected()
    }

    override fun onDestroy() {
        connected = false
        handler.removeCallbacks(heartbeat)
        io.shutdown()
        super.onDestroy()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        forward(sbn, Prefs(this))
    }

    private fun forward(sbn: StatusBarNotification, prefs: Prefs) {
        if (sbn.packageName !in prefs.packageSet()) return
        val n = sbn.notification ?: return
        if ((n.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return
        val ex = n.extras ?: return
        val title = ex.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""
        val text = ex.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: ""
        val big = ex.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString() ?: ""
        if (title.isBlank() && text.isBlank() && big.isBlank()) return

        val json = JSONObject()
            .put("package", sbn.packageName)
            .put("key", sbn.key)
            .put("title", title)
            .put("text", text)
            .put("bigText", big)
            .put("postedAt", sbn.postTime)
            .toString()
        prefs.log("↑ ${text.ifBlank { big }.take(70)}")
        SendWorker.enqueue(applicationContext, json)
    }

    private fun sendHeartbeat() {
        val prefs = Prefs(this)
        if (!prefs.isConfigured()) return
        io.execute {
            try {
                val r = Api.post(prefs, "/api/device/heartbeat", JSONObject().put("info", android.os.Build.MODEL).toString())
                val ts = java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.getDefault()).format(java.util.Date())
                prefs.lastHeartbeat = if (r.code in 200..299) "$ts ✔" else "$ts ✖ ${r.code} ${r.body.take(60)}"
            } catch (e: Exception) {
                prefs.lastHeartbeat = "sin conexión (${e.javaClass.simpleName})"
            }
        }
    }

    companion object {
        private const val HEARTBEAT_MS = 60_000L
    }
}
