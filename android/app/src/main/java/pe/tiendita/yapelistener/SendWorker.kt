package pe.tiendita.yapelistener

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Envía UNA notificación al servidor. WorkManager guarda la tarea en disco, así que
 * si no hay internet (o el celular se reinicia) se reintenta sola hasta enviarse:
 * esta es la "cola offline" de la app.
 */
class SendWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {

    override suspend fun doWork(): Result {
        val prefs = Prefs(applicationContext)
        val json = inputData.getString(KEY_JSON) ?: return Result.failure()
        if (!prefs.isConfigured()) return Result.retry()
        return try {
            val r = Api.post(prefs, "/api/device/notifications", json)
            when {
                r.code in 200..299 -> {
                    prefs.log("✔ enviado (${summary(r.body)})")
                    Result.success()
                }
                r.code == 401 || r.code == 503 -> {
                    // Secreto u hora mal configurados: se reintenta (para cuando lo corrijas)
                    prefs.log("✖ servidor rechazó (${r.code}): ${r.body.take(80)}")
                    if (runAttemptCount > 200) Result.failure() else Result.retry()
                }
                r.code in 400..499 -> {
                    prefs.log("✖ error ${r.code}: ${r.body.take(80)}")
                    Result.failure()
                }
                else -> Result.retry()
            }
        } catch (e: Exception) {
            prefs.log("… sin conexión, se reintentará (${e.javaClass.simpleName})")
            Result.retry()
        }
    }

    private fun summary(body: String): String =
        Regex("\"result\":\"(\\w+)\"").find(body)?.groupValues?.get(1) ?: "ok"

    companion object {
        private const val KEY_JSON = "json"

        fun enqueue(context: Context, json: String) {
            val req = OneTimeWorkRequestBuilder<SendWorker>()
                .setInputData(Data.Builder().putString(KEY_JSON, json).build())
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context).enqueue(req)
        }
    }
}
