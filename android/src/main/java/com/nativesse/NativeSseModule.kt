package com.nativesse

import com.facebook.fbreact.specs.NativeNativeSseSpec
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.module.annotations.ReactModule
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.concurrent.ConcurrentHashMap

/**
 * V2 TurboModule implementation.
 *
 * Changes from V1:
 *  • onEvent callback now includes byteLength and retryMs parameters.
 *  • onError callback now includes an errorCode string.
 *  • maxLineLength option forwarded to SseConnection.
 *  • Module invalidate() cleans up all connections on unmount.
 */
@ReactModule(name = NativeSseModule.NAME)
class NativeSseModule(private val reactContext: ReactApplicationContext) :
    NativeNativeSseSpec(reactContext) {

    companion object {
        const val NAME = "NativeNativeSse"
    }

    private val connections = ConcurrentHashMap<String, SseConnection>()

    // ─── React Methods ──────────────────────────────────────────────────────────

    override fun connect(streamId: String, url: String, options: ReadableMap) {
        val method    = options.getString("method") ?: "GET"
        val body      = options.getString("body")   ?: ""
        val timeoutMs = if (options.hasKey("timeout")) options.getInt("timeout").toLong() else 0L

        val headers = mutableMapOf<String, String>()
        options.getMap("headers")?.entryIterator?.forEach { e ->
            headers[e.key] = e.value?.toString() ?: ""
        }

        // Cancel any existing connection with this stream ID before creating a new one.
        connections[streamId]?.disconnect()

        val connection = SseConnection(
            streamId  = streamId,
            url       = url,
            method    = method,
            headers   = headers,
            body      = body.ifEmpty { null },
            timeoutMs = timeoutMs,

            onOpen = { statusCode, respHeaders ->
                val params: WritableMap = Arguments.createMap()
                params.putString("streamId",   streamId)
                params.putInt("statusCode",    statusCode)
                val hdrsMap = Arguments.createMap()
                for ((k, v) in respHeaders) hdrsMap.putString(k, v)
                params.putMap("headers", hdrsMap)
                emitOpen(params)
            },

            onChunk = { chunk, byteLength ->
                val params: WritableMap = Arguments.createMap()
                params.putString("streamId",   streamId)
                params.putString("chunk",      chunk)
                params.putInt("byteLength",    byteLength)
                emitChunk(params)
            },

            onError = { message, statusCode, errorCode, isFatal, retryAfter ->
                val params: WritableMap = Arguments.createMap()
                params.putString("streamId",  streamId)
                params.putString("message",   message)
                params.putString("errorCode", errorCode)
                params.putBoolean("isFatal",  isFatal)
                if (statusCode != null) params.putInt("statusCode", statusCode)
                if (!retryAfter.isNullOrEmpty()) params.putString("retryAfter", retryAfter)
                emitError(params)
                // Every error ends this connection, fatal or not: JS reconnects
                // under a new streamId, so keeping the entry only leaked it.
                connections.remove(streamId)
            },

            onClose = {
                val params: WritableMap = Arguments.createMap()
                params.putString("streamId", streamId)
                emitClose(params)
                connections.remove(streamId)
            },
        )

        connections[streamId] = connection
        connection.connect()
    }

    override fun disconnect(streamId: String) {
        connections.remove(streamId)?.disconnect()
    }

    override fun disconnectAll() {
        connections.values.forEach { it.disconnect() }
        connections.clear()
    }

    // Kept in the spec for the legacy bridge's NativeEventEmitter; no-ops.
    // Note: codegen maps the spec's `number` to `Double`, not `Int`.
    override fun addListener(@Suppress("UNUSED_PARAMETER") eventName: String) {}
    override fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Double) {}

    // ─── Lifecycle ──────────────────────────────────────────────────────────────

    override fun invalidate() {
        super.invalidate()
        connections.values.forEach { it.disconnect() }
        connections.clear()
    }

    // ─── Helpers ────────────────────────────────────────────────────────────────

    // New Architecture: the typed emitters codegen generated from the spec's
    // `onOpen` / `onChunk` / … members. The TurboModule runtime installs the
    // callback they use when JS first loads the module. Without it (legacy
    // bridge, RN 0.76–0.81 with the New Architecture off) fall back to the
    // global RCTDeviceEventEmitter under the old `sse_*` names.
    private val typedEvents: Boolean
        get() = mEventEmitterCallback != null

    private fun emitOpen(params: WritableMap) =
        if (typedEvents) emitOnOpen(params) else emitLegacy("sse_open", params)

    private fun emitChunk(params: WritableMap) =
        if (typedEvents) emitOnChunk(params) else emitLegacy("sse_chunk", params)

    private fun emitError(params: WritableMap) =
        if (typedEvents) emitOnError(params) else emitLegacy("sse_error", params)

    private fun emitClose(params: WritableMap) =
        if (typedEvents) emitOnClose(params) else emitLegacy("sse_close", params)

    private fun emitLegacy(name: String, params: WritableMap) {
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            ?.emit(name, params)
    }
}
