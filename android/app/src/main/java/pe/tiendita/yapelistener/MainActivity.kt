package pe.tiendita.yapelistener

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import java.util.concurrent.Executors

class MainActivity : Activity() {

    private lateinit var prefs: Prefs
    private val handler = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private val refresher = object : Runnable {
        override fun run() { refresh(); handler.postDelayed(this, 2000) }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        prefs = Prefs(this)

        val url = findViewById<EditText>(R.id.serverUrl)
        val dev = findViewById<EditText>(R.id.deviceId)
        val sec = findViewById<EditText>(R.id.secret)
        val pkg = findViewById<EditText>(R.id.packages)
        url.setText(prefs.serverUrl)
        dev.setText(prefs.deviceId)
        sec.setText(prefs.secret)
        pkg.setText(prefs.packages)

        findViewById<Button>(R.id.save).setOnClickListener {
            prefs.serverUrl = url.text.toString()
            prefs.deviceId = dev.text.toString()
            prefs.secret = sec.text.toString()
            prefs.packages = pkg.text.toString()
            if (!prefs.isConfigured()) {
                toast("Revisa la URL (http/https) y que la clave tenga 16+ caracteres")
                return@setOnClickListener
            }
            testConnection()
        }

        findViewById<Button>(R.id.permission).setOnClickListener {
            startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }

        findViewById<Button>(R.id.battery).setOnClickListener { requestBatteryExemption() }

        findViewById<Button>(R.id.rebind).setOnClickListener {
            NotificationListenerService.requestRebind(ComponentName(this, YapeListenerService::class.java))
            toast("Reconexión solicitada")
        }
    }

    override fun onResume() {
        super.onResume()
        handler.post(refresher)
    }

    override fun onPause() {
        handler.removeCallbacks(refresher)
        super.onPause()
    }

    override fun onDestroy() {
        io.shutdown()
        super.onDestroy()
    }

    private fun hasListenerPermission(): Boolean =
        NotificationManagerCompat.getEnabledListenerPackages(this).contains(packageName)

    private fun isBatteryExempt(): Boolean {
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        return pm.isIgnoringBatteryOptimizations(packageName)
    }

    @SuppressLint("BatteryLife")
    private fun requestBatteryExemption() {
        try {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (_: Exception) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    private fun refresh() {
        val ok = hasListenerPermission()
        val bat = isBatteryExempt()
        val status = findViewById<TextView>(R.id.status)
        status.text = buildString {
            append(if (ok) "✅ Permiso de notificaciones: concedido\n" else "❌ Permiso de notificaciones: FALTA (botón 1)\n")
            append(if (bat) "✅ Batería: sin restricciones\n" else "⚠ Batería: optimizada (botón 2)\n")
            append(if (prefs.isConfigured()) "✅ Servidor configurado\n" else "❌ Servidor sin configurar\n")
            append("Último latido: ${prefs.lastHeartbeat}\n")
            append("Modelo: ${Build.MANUFACTURER} ${Build.MODEL}")
        }
        status.setBackgroundColor(if (ok && prefs.isConfigured()) 0xFFE7F6EC.toInt() else 0xFFFDECEC.toInt())
        findViewById<TextView>(R.id.log).text = prefs.getLog().joinToString("\n")
    }

    private fun testConnection() {
        toast("Probando…")
        io.execute {
            val msg = try {
                val r = Api.post(prefs, "/api/device/heartbeat", JSONObject().put("info", Build.MODEL).toString())
                if (r.code in 200..299) "Conexión correcta ✔" else "Error ${r.code}: ${r.body.take(120)}"
            } catch (e: Exception) {
                "No se pudo conectar: ${e.message}"
            }
            prefs.log("prueba: $msg")
            runOnUiThread { toast(msg); refresh() }
        }
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()
}
