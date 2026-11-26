package com.myaiteam.shell

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.security.KeyStore
import java.util.UUID

internal data class PairingSettings(
    val serverUrl: String,
    val accessToken: String,
    val allowLocalHttpDebug: Boolean,
    val pushEnabled: Boolean,
    val notifyAgentReplies: Boolean
)

internal data class PairingState(val settings: PairingSettings, val generation: String, val lastSeq: Long) {
    fun change(expected: String, next: PairingSettings, freshGeneration: () -> String): PairingState? {
        if (expected != generation) return null
        if (next == settings) return this
        val sameLedger = next.serverUrl == settings.serverUrl && next.accessToken == settings.accessToken
        return PairingState(next, freshGeneration(), if (sameLedger) lastSeq else 0L)
    }

    fun consumed(expected: String, seq: Long): Long? = seq.takeIf { expected == generation && it > lastSeq }
}

class ConfigStore(context: Context) {

    private val appCtx: Context = context.applicationContext
    val initError: Throwable? get() = synchronized(storeLock) { sharedError }

    init {
        synchronized(storeLock) {
            if (prefs == null) initializeEncryptedPrefs()
        }
    }

    private fun initializeEncryptedPrefs(): Boolean {
        val firstAttempt = runCatching { createEncryptedPrefs(appCtx) }
        if (firstAttempt.isSuccess) {
            prefs = firstAttempt.getOrNull()
            sharedError = null
            return true
        }
        // Retry once without destructively wiping persisted credentials on transient keystore errors.
        val secondAttempt = runCatching { createEncryptedPrefs(appCtx) }
        if (secondAttempt.isSuccess) {
            prefs = secondAttempt.getOrNull()
            sharedError = null
            return true
        }
        val err = secondAttempt.exceptionOrNull() ?: firstAttempt.exceptionOrNull()
        if (err != null && firstAttempt.exceptionOrNull() != null && err !== firstAttempt.exceptionOrNull()) {
            err.addSuppressed(firstAttempt.exceptionOrNull())
        }
        prefs = null
        sharedError = err
        return false
    }

    fun hasInitError(): Boolean = synchronized(storeLock) { prefs == null }

    fun retryInit(): Boolean = synchronized(storeLock) { prefs != null || initializeEncryptedPrefs() }

    fun resetEncryptedStore(): Boolean = synchronized(storeLock) {
        if (prefs != null) return@synchronized false // Another instance already recovered it.
        resetCorruptedKeystoreAndPrefs(appCtx)
        initializeEncryptedPrefs()
    }

    private fun createEncryptedPrefs(ctx: Context): SharedPreferences {
        val masterKey = MasterKey.Builder(ctx)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()

        return EncryptedSharedPreferences.create(
            ctx,
            PREFS_FILE,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        ).also { p ->
            if (!p.contains(KEY_GENERATION)) {
                p.edit().putString(KEY_GENERATION, UUID.randomUUID().toString()).apply()
            }
        }
    }

    private fun resetCorruptedKeystoreAndPrefs(ctx: Context) {
        runCatching { ctx.deleteSharedPreferences(PREFS_FILE) }
        runCatching {
            val ks = KeyStore.getInstance("AndroidKeyStore")
            ks.load(null)
            if (ks.containsAlias(MasterKey.DEFAULT_MASTER_KEY_ALIAS)) {
                ks.deleteEntry(MasterKey.DEFAULT_MASTER_KEY_ALIAS)
            }
        }
    }

    val serverUrl get() = synchronized(storeLock) { prefs?.getString(KEY_SERVER_URL, "").orEmpty() }
    val accessToken get() = synchronized(storeLock) { prefs?.getString(KEY_ACCESS_TOKEN, "").orEmpty() }
    val allowLocalHttpDebug get() = synchronized(storeLock) { prefs?.getBoolean(KEY_ALLOW_LOCAL_HTTP, false) ?: false }
    val pushEnabled get() = synchronized(storeLock) { prefs?.getBoolean(KEY_PUSH_ENABLED, true) ?: true }
    val notifyAgentReplies get() = synchronized(storeLock) { prefs?.getBoolean(KEY_NOTIFY_AGENT_REPLIES, true) ?: true }
    val lastSeq get() = synchronized(storeLock) { prefs?.getLong(KEY_LAST_SEQ, 0L) ?: 0L }

    internal fun snapshot(): PairingState = synchronized(storeLock) {
        PairingState(PairingSettings(serverUrl, accessToken, allowLocalHttpDebug, pushEnabled, notifyAgentReplies),
            prefs?.getString(KEY_GENERATION, "").orEmpty(), lastSeq)
    }

    internal fun savePairing(expected: String, settings: PairingSettings): Boolean = synchronized(storeLock) {
        val p = prefs ?: return@synchronized false
        val current = snapshot()
        val next = current.change(expected, settings) { UUID.randomUUID().toString() } ?: return@synchronized false
        if (next != current) {
            p.edit().putString(KEY_SERVER_URL, settings.serverUrl).putString(KEY_ACCESS_TOKEN, settings.accessToken)
                .putBoolean(KEY_ALLOW_LOCAL_HTTP, settings.allowLocalHttpDebug).putBoolean(KEY_PUSH_ENABLED, settings.pushEnabled)
                .putBoolean(KEY_NOTIFY_AGENT_REPLIES, settings.notifyAgentReplies).putString(KEY_GENERATION, next.generation)
                .putLong(KEY_LAST_SEQ, next.lastSeq).apply()
        }
        true
    }

    // Serialize the effect itself with re-pairing, not just the test preceding it.
    internal fun withCurrent(generation: String, effect: () -> Unit): Boolean = synchronized(storeLock) {
        if (prefs?.getString(KEY_GENERATION, null) != generation) return@synchronized false
        effect()
        true
    }

    internal fun advanceConsumed(generation: String, seq: Long) = synchronized(storeLock) {
        snapshot().consumed(generation, seq)?.let { prefs?.edit()?.putLong(KEY_LAST_SEQ, it)?.apply() }
    }

    fun hasValidConfig(): Boolean {
        val settings = snapshot().settings
        return settings.accessToken.isNotBlank() && UrlValidator.validateAndNormalize(
            settings.serverUrl, allowLocalHttpDebug = settings.allowLocalHttpDebug
        ).valid
    }

    companion object {
        private val storeLock = Any()
        private var prefs: SharedPreferences? = null
        private var sharedError: Throwable? = null
        private const val KEY_GENERATION = "pairing_generation"
        private const val PREFS_FILE = "my_ai_team_secure_prefs"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_ACCESS_TOKEN = "access_token"
        private const val KEY_ALLOW_LOCAL_HTTP = "allow_local_http_debug"
        private const val KEY_PUSH_ENABLED = "push_enabled"
        private const val KEY_NOTIFY_AGENT_REPLIES = "notify_agent_replies"
        private const val KEY_LAST_SEQ = "last_seq"
    }
}
