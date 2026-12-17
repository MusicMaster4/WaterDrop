package dev.jubarte.waterdrop.transfer

import java.util.concurrent.ConcurrentHashMap

/**
 * Picks the server route each chunk request goes to.
 *
 * The first endpoint is the route the app already verified (`activeUrl`), so
 * every chunk starts there. The other advertised routes (Direct, HTTPS, Serve)
 * are only failover candidates: they are often unreachable — e.g. Direct is
 * firewalled while the shelf runs over Serve — and sending a chunk to one of
 * them first leaves that chunk hanging on a connect timeout while the rest of
 * the file is already done.
 *
 * A route loses priority only after it actually fails. The least-failed route
 * wins, ties go to the original order, so a single transient error never
 * strands the transfer on a dead route.
 */
class EndpointSelector(endpoints: List<String>) {
    private val order: List<String> = endpoints.filter { it.isNotBlank() }.distinct()
    private val failures = ConcurrentHashMap<String, Int>()

    init {
        require(order.isNotEmpty()) { "No server endpoints available" }
    }

    fun pick(): String = order.withIndex()
        .minWith(compareBy<IndexedValue<String>> { failures[it.value] ?: 0 }.thenBy { it.index })
        .value

    fun reportFailure(endpoint: String) {
        failures.merge(endpoint, 1, Int::plus)
    }

    fun reportSuccess(endpoint: String) {
        failures.remove(endpoint)
    }
}
