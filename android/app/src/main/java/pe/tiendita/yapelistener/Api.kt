package pe.tiendita.yapelistener

import java.net.HttpURLConnection
import java.net.URL
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Cliente HTTP mínimo. Cada petición va firmada:
 *   X-Signature = hex(HMAC_SHA256(secreto, timestamp + "." + cuerpo))
 * El secreto nunca viaja por la red.
 */
object Api {
    data class Result(val code: Int, val body: String)

    private fun hmacHex(secret: String, data: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return mac.doFinal(data.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }

    fun post(prefs: Prefs, path: String, json: String): Result {
        val ts = System.currentTimeMillis().toString()
        val conn = URL(prefs.serverUrl + path).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 15000
            conn.readTimeout = 20000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            conn.setRequestProperty("X-Device-Id", prefs.deviceId)
            conn.setRequestProperty("X-Timestamp", ts)
            conn.setRequestProperty("X-Signature", hmacHex(prefs.secret, "$ts.$json"))
            conn.setRequestProperty("X-App-Version", BuildConfigLite.VERSION)
            conn.outputStream.use { it.write(json.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader()?.use { it.readText() } ?: ""
            return Result(code, body)
        } finally {
            conn.disconnect()
        }
    }
}

object BuildConfigLite {
    const val VERSION = "1.0"
}
