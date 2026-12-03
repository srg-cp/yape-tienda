package pe.tiendita.yapelistener

import android.content.Context
import android.content.SharedPreferences
import java.util.UUID

/** Configuración guardada en el celular. */
class Prefs(context: Context) {
    private val sp: SharedPreferences =
        context.applicationContext.getSharedPreferences("config", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = sp.getString("serverUrl", "") ?: ""
        set(v) = sp.edit().putString("serverUrl", v.trim().trimEnd('/')).apply()

    var deviceId: String
        get() {
            val v = sp.getString("deviceId", null)
            if (!v.isNullOrBlank()) return v
            val gen = "cel-" + UUID.randomUUID().toString().take(6)
            sp.edit().putString("deviceId", gen).apply()
            return gen
        }
        set(v) = sp.edit().putString("deviceId", v.trim()).apply()

    var secret: String
        get() = sp.getString("secret", "") ?: ""
        set(v) = sp.edit().putString("secret", v.trim()).apply()

    /** Paquetes cuyas notificaciones se reenvían (separados por coma). */
    var packages: String
        get() = sp.getString("packages", DEFAULT_PACKAGES) ?: DEFAULT_PACKAGES
        set(v) = sp.edit().putString("packages", v.trim().ifBlank { DEFAULT_PACKAGES }).apply()

    fun packageSet(): Set<String> =
        packages.split(',').map { it.trim() }.filter { it.isNotEmpty() }.toSet()

    fun isConfigured(): Boolean = serverUrl.startsWith("http") && secret.length >= 16

    var lastHeartbeat: String
        get() = sp.getString("lastHeartbeat", "nunca") ?: "nunca"
        set(v) = sp.edit().putString("lastHeartbeat", v).apply()

    /** Últimos eventos para mostrar en pantalla (máx. 30 líneas). */
    fun log(line: String) {
        val ts = java.text.SimpleDateFormat("dd/MM HH:mm:ss", java.util.Locale.getDefault()).format(java.util.Date())
        val lines = (listOf("$ts  $line") + getLog()).take(30)
        sp.edit().putString("log", lines.joinToString("\n")).apply()
    }

    fun getLog(): List<String> =
        (sp.getString("log", "") ?: "").split("\n").filter { it.isNotBlank() }

    companion object {
        const val DEFAULT_PACKAGES = "com.bcp.innovacxion.yapeapp"
    }
}
