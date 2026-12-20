package dev.jubarte.waterdrop.transfer

import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.Protocol
import java.net.InetAddress
import java.net.Socket
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory

/**
 * Custom tuned HTTP clients for WaterDrop Android.
 *
 * Unlike mobile browsers (hard-capped at 6 HTTP/1.1 connections per origin),
 * `bulkClient` opens independent HTTP/1.1 TCP connections over Tailscale
 * WireGuard with TCP_NODELAY and lets Android's Linux kernel TCP buffer
 * autotuning (`tcp_moderate_rcvbuf`) scale windows dynamically for both fast
 * Wi-Fi/5G and high-RTT/DERP links without locking oversized buffers that cause
 * bufferbloat.
 */
object TransferHttpClient {

    private class TunedSocketFactory(
        private val delegate: SocketFactory = getDefault(),
    ) : SocketFactory() {
        private fun tune(socket: Socket): Socket = socket.apply {
            // Keep Nagle off for instant chunk headers/ACKs, but do NOT call
            // setReceiveBufferSize/setSendBufferSize: on Linux/Android that sets
            // SOCK_RCVBUF_LOCK / SOCK_SNDBUF_LOCK and disables kernel TCP window
            // autotuning (causing bufferbloat on DERP/5G or clamping on fast Wi-Fi).
            runCatching { tcpNoDelay = true }
            runCatching { keepAlive = true }
        }

        override fun createSocket(): Socket = tune(delegate.createSocket())
        override fun createSocket(host: String, port: Int): Socket = tune(delegate.createSocket(host, port))
        override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
            tune(delegate.createSocket(host, port, localHost, localPort))

        override fun createSocket(host: InetAddress, port: Int): Socket = tune(delegate.createSocket(host, port))
        override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
            tune(delegate.createSocket(address, port, localAddress, localPort))
    }

    /** High-concurrency HTTP/1.1 client strictly for parallel chunk uploads & downloads. */
    val bulkClient: OkHttpClient by lazy {
        val dispatcher = Dispatcher().apply {
            maxRequests = 64
            maxRequestsPerHost = 32
        }
        OkHttpClient.Builder()
            .dispatcher(dispatcher)
            .connectionPool(ConnectionPool(32, 90, TimeUnit.SECONDS))
            .protocols(listOf(Protocol.HTTP_1_1))
            .socketFactory(TunedSocketFactory())
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(25, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    /** Fast API / probe / GitHub updater client. */
    val apiClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectionPool(ConnectionPool(12, 60, TimeUnit.SECONDS))
            .socketFactory(TunedSocketFactory())
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    /** Allow two missed 25s heartbeats before reconnecting a half-open stream. */
    val sseClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .socketFactory(TunedSocketFactory())
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(55, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }
}
