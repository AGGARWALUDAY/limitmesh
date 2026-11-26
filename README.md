# LimitMesh — Distributed Rate Limiter

A distributed rate-limiting service for APIs, built with **Node.js, Express, Redis and Lua**. Counters live in shared Redis state and every allow/deny decision runs as one atomic Lua script, so the limit holds across multiple app instances and under concurrent load.

**Highlights**

- **4 algorithms**, switched with one setting: fixed window, sliding window log, sliding window counter, token bucket
- **Race-free:** each decision is a single Redis Lua script (verified with a 160-request, 20-user concurrency test: exactly 5 allowed with a limit of 5)
- **Resilient:** circuit breaker, fast failure when Redis is down, configurable fail-open / fail-closed
- **Observable:** Prometheus metrics and Grafana
- **Runs in one command:** Docker Compose with Nginx load-balancing two app instances

> **TODO:** add a screenshot here: a `429` response next to the Grafana dashboard.

> **Scope:** a working service prototype with sample routes (`/` and `/test`). It is not a published SDK, an API gateway, or a multi-tenant rate-limit platform. See [Known limitations](#known-limitations) and [Future work](#future-work).

## Contents

[Architecture](#architecture) · [Algorithms](#rate-limiting-algorithms) · [Quick start](#quick-start) · [Configuration](#configuration) · [Endpoints and headers](#http-endpoints-and-response-headers) · [Failure handling](#failure-handling) · [Monitoring](#monitoring) · [Testing](#testing) · [Benchmarks](#local-benchmark-results) · [Design decisions](#design-decisions-and-trade-offs) · [Known limitations](#known-limitations) · [Future work](#future-work)

## Architecture

```mermaid
flowchart TD
    C[Clients] --> N[Nginx load balancer]
    N --> A1[App instance 1]
    N --> A2[App instance 2]
    A1 --> R[(Redis: atomic Lua scripts)]
    A2 --> R
    A1 -. /metrics .-> P[Prometheus]
    A2 -. /metrics .-> P
    P --> G[Grafana]
```

Inside each instance, a request flows through:

**middleware → strategy (one of 4 algorithms) → storage layer (circuit breaker + Redis store) → Redis Lua script → decision**

| Outcome                        | Response                       |
| ------------------------------ | ------------------------------ |
| Allowed                        | Continues to the route (`200`) |
| Quota exceeded                 | `429 Too Many Requests`        |
| Redis unavailable, fail-closed | `503 Service Unavailable`      |
| Redis unavailable, fail-open   | Request continues              |

Redis holds the shared rate-limit state. Each app process has its own `RedisStore` and circuit breaker; Prometheus scrapes `/metrics` on both containers.

### Request lifecycle

1. A client sends a request to Nginx on port `8080`, which forwards it to one app instance.
2. The middleware identifies the client from the `X-Test-IP` header when present (a testing aid, see [limitations](#known-limitations)), otherwise from `req.ip`.
3. The configured strategy runs its Lua script, which checks and updates state atomically.
4. The middleware calls `next()` or returns `429` / `503`, setting rate-limit headers when a decision was made.

## Rate-limiting algorithms

Select one with `RATE_LIMIT_ALGORITHM`. Each has a Lua script in `lua/`.

| Algorithm                | How it works                                                                               | Main trade-off                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fixed-window`           | Counts requests in a fixed time bucket with a key expiry.                                  | Low memory and simple, but requests can bunch at window boundaries (up to ~2x the limit across an edge).                                                                                                   |
| `sliding-window-log`     | Stores request timestamps in a sorted set, drops expired ones, counts the rest.            | Exact rolling-window enforcement, but stores one entry per request.                                                                                                                                        |
| `sliding-window-counter` | Weights the previous window's count plus the current count to estimate the rolling window. | Lower memory than the log, but the count is an estimate.                                                                                                                                                   |
| `token-bucket`           | Consumes one token per request and refills over time up to the capacity.                   | Allows controlled bursts. A new client starts with a **full bucket**, so in the first window it can make roughly `capacity + refill` requests. Use a sliding window if you need a hard per-window ceiling. |

> **TODO:** add measured Redis memory per key for each algorithm (from your memory comparison).

## Quick start

Requires Git, Docker with Docker Compose, and `curl`. k6 is needed only for load tests.

```bash
git clone https://github.com/AGGARWALUDAY/limitmesh.git
cd limitmesh
docker compose up --build -d
docker compose ps
```

This starts Nginx, two app instances, Redis, Prometheus and Grafana. The apps wait for the Redis health check before starting.

**Send requests.** The default is `sliding-window-log`, 5 requests per 60 seconds:

```bash
for i in 1 2 3 4 5 6; do
  curl -s -o /dev/null -w "%{http_code}\n" -H "X-Test-IP: demo-client-1" http://localhost:8080/
done
# 200 200 200 200 200 429
```

Use a different `X-Test-IP` value to simulate another client.

| Service       | URL                   |
| ------------- | --------------------- |
| App via Nginx | http://localhost:8080 |
| Prometheus    | http://localhost:9090 |
| Grafana       | http://localhost:3001 |

In Grafana, add a Prometheus data source with URL `http://prometheus:9090` (the address inside the Compose network).

**Logs:** `docker compose logs -f app1 app2`
**Stop:** `docker compose down` (add `-v` to also delete the Redis, Prometheus and Grafana volumes)

## Configuration

Create a `.env` file in the project root (see `.env.example`). Docker Compose passes these to the app containers.

| Variable                        | Default                  | Description                                                                      |
| ------------------------------- | ------------------------ | -------------------------------------------------------------------------------- |
| `RATE_LIMIT_ALGORITHM`          | `sliding-window-log`     | `fixed-window`, `sliding-window-log`, `sliding-window-counter` or `token-bucket` |
| `RATE_LIMIT_LIMIT`              | `5`                      | Request limit for the three window-based algorithms                              |
| `RATE_LIMIT_WINDOW_MS`          | `60000`                  | Window length in milliseconds                                                    |
| `RATE_LIMIT_FAIL_MODE`          | `closed`                 | `open` or `closed` when Redis is unavailable                                     |
| `TOKEN_BUCKET_CAPACITY`         | `5`                      | Maximum tokens in the bucket                                                     |
| `TOKEN_BUCKET_REFILL_RATE`      | `5`                      | Tokens added per refill window                                                   |
| `TOKEN_BUCKET_REFILL_WINDOW_MS` | `60000`                  | Refill window in milliseconds                                                    |
| `REDIS_URL`                     | `redis://127.0.0.1:6379` | Redis connection (set to `redis://redis:6379` in Compose)                        |

After changing configuration, recreate the app containers:

```bash
docker compose up -d --build --force-recreate app1 app2
```

Example: capacity `10`, refill rate `5`, window `60000` starts with up to 10 tokens and refills 5 per minute, up to the capacity.

## HTTP endpoints and response headers

| Method | Path       | Behavior                                             |
| ------ | ---------- | ---------------------------------------------------- |
| `GET`  | `/`        | `Request passed through rate limiter` when allowed   |
| `GET`  | `/test`    | `Hello World` when allowed                           |
| `GET`  | `/metrics` | Prometheus metrics (mounted before the rate limiter) |

| Header                                               | Meaning                                                         |
| ---------------------------------------------------- | --------------------------------------------------------------- |
| `X-RateLimit-Limit`                                  | Configured limit (token bucket: capacity)                       |
| `X-RateLimit-Remaining`                              | Requests or tokens remaining                                    |
| `X-RateLimit-Reset`                                  | Reset time, Unix seconds                                        |
| `X-RateLimit-Last-Request`, `X-RateLimit-Reset-Time` | Human-readable timestamps formatted for `Asia/Kolkata`          |
| `Retry-After`                                        | Seconds to wait, set when the strategy reports a positive delay |

## Failure handling

The Redis store wraps every operation in a circuit breaker:

| State       | Behavior                                                                    |
| ----------- | --------------------------------------------------------------------------- |
| `CLOSED`    | Normal Redis operations                                                     |
| `OPEN`      | After 3 storage failures, requests fail fast for 10 s without calling Redis |
| `HALF_OPEN` | After the timeout, one probe request tests whether Redis recovered          |

With Redis down, requests fail in about a millisecond rather than hanging. What happens next is the failure policy:

- **Fail-closed (`closed`):** return `503`. Protection is favored, but legitimate traffic is blocked during the outage.
- **Fail-open (`open`):** let the request through. Availability is favored, but the limit is not enforced during the outage.
  The breaker is per app process, not shared through Redis.

## Monitoring

Each instance exposes `/metrics`; Prometheus scrapes `app1:3000` and `app2:3000` every 15 s.

| Metric                                       | Type      | Purpose                                                            |
| -------------------------------------------- | --------- | ------------------------------------------------------------------ |
| `limitmesh_requests_total`                   | Counter   | Requests by algorithm and outcome (`allowed`, `rejected`, `error`) |
| `limitmesh_rate_limit_rejections_total`      | Counter   | Requests rejected by the limiter                                   |
| `limitmesh_redis_errors_total`               | Counter   | Redis errors by operation                                          |
| `limitmesh_redis_operation_duration_seconds` | Histogram | Redis latency by operation                                         |
| `limitmesh_circuit_breaker_state`            | Gauge     | `0` closed, `1` half-open, `2` open                                |

Default Node.js process metrics are also collected. Scrapes of `/metrics` are excluded from the request counters.

> **TODO:** add a Grafana dashboard screenshot and commit the dashboard JSON under `monitoring/`.

## Testing

**Unit tests** (in-memory store, no Redis needed):

```bash
npm ci
npm test
```

**k6 tests** (start the Compose stack first, run from the repo root):

```bash
k6 run loadtest/smoke.js
k6 run loadtest/enforcement.js
k6 run loadtest/atomic-concurrency.js
k6 run loadtest/normal-load.js
k6 run loadtest/burst.js
k6 run loadtest/stress.js
```

| Script                                    | What it checks                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------- |
| `smoke.js`                                | Basic request flow, Nginx forwarding, rate-limit headers                        |
| `enforcement.js`                          | One identity per virtual user, expected allowed/rejected split for a limit of 5 |
| `atomic-concurrency.js`                   | Concurrent requests on one shared identity: only 5 of 160 accepted              |
| `normal-load.js`, `burst.js`, `stress.js` | Response validity, latency thresholds, dropped iterations                       |

`enforcement.js` and `atomic-concurrency.js` expect a limit of 5. Restore that setting after benchmarking.

**Benchmarking:** `loadtest/algorithm-benchmark.js` runs 30 s at 10 iterations/s. For a comparison, set a high limit first (for example `RATE_LIMIT_LIMIT=1000`; for token bucket also set capacity and refill rate to `1000`), then run it once per algorithm, several times, in the same environment.

## Local benchmark results

Median of three 30 s runs per algorithm at 10 requests/s, recorded during development.

| Algorithm              | Median avg latency | Median P95 | Median P99 |
| ---------------------- | -----------------: | ---------: | ---------: |
| Fixed Window           |            6.52 ms |   12.52 ms |   26.74 ms |
| Sliding Window Log     |            6.59 ms |   10.33 ms |   14.11 ms |
| Sliding Window Counter |            6.21 ms |   10.60 ms |   17.11 ms |
| Token Bucket           |            5.86 ms |    9.28 ms |   14.61 ms |

This is a **local baseline at about 10 requests/s**, not a capacity claim. It includes the path through Nginx and Express to Redis and depends on the host machine and Docker. At this rate the differences are small and do not establish one best algorithm.

The atomic concurrency scenario (20 virtual users x 8 requests, one shared identity) accepted 5 and rejected 155 with no unexpected status.

> **TODO:** add (1) a high-rate run (for example 500+ requests/s) to show where the algorithms diverge, and (2) a Redis failure test: kill Redis mid-run, record how fast the breaker opened and how long recovery took, with a graph.

## Design decisions and trade-offs

- **Why Redis:** an in-memory counter belongs to one process, so two instances would each allow the full quota. Redis gives them one shared state.
- **Why Lua:** a rate-limit decision is read, check, update. As separate commands, concurrent requests can read the same old value and both pass. A Lua script runs atomically in Redis, so that cannot happen.
- **Why four algorithms:** different APIs need different behavior: simple and cheap (fixed), exact (log), low-overhead approximation (counter), or bursts with a controlled average rate (token bucket).
- **Why Redis `TIME` in the token bucket:** all instances then use one clock. The two sliding-window algorithms take the timestamp from the app process, so keep app clocks synchronized.
- **Why Nginx and two instances:** it demonstrates that state is shared across instances, which a single-process limiter cannot.
- **Why a configurable fail mode:** availability versus protection is a per-deployment decision.

## Known limitations

This is a learning and demonstration project. Before exposing it to untrusted traffic:

1. **Client identity:** `X-Test-IP` is accepted as the client identifier for testing, so a caller can spoof it and bypass the limit. Remove it or allow it only in a test environment, and derive identity from authentication or a correctly configured proxy chain.
2. **Proxy trust:** Express uses `trust proxy = 1` (one proxy hop). Review it for your deployment topology.
3. **Metrics exposure:** `/metrics` is reachable through the Nginx catch-all. Restrict it to monitoring traffic.
4. **Policy management:** one algorithm and one set of limits via environment variables; no per-user, per-route or per-API-key policies.
5. **Single Redis:** a single point of failure, mitigated by the breaker and fail mode but not eliminated.
6. **Grafana provisioning:** the data source and dashboards are not provisioned in Compose yet.
7. **Scale:** the benchmark is a small local baseline. Capacity, Redis memory, failover and multi-region behavior need separate testing.

## Future work

- API-key identification with a configurable `keyGenerator`
- Per-tenant and per-route limit policies
- Redis authentication, and Sentinel or Cluster for high availability
- Provisioned Grafana dashboard
- Published npm package and client SDK

## Project structure

```text
.
├── server.js               # entry point, config from environment
├── middleware/RateLimiter.js   # validates options, selects strategy
├── strategies/             # one file per algorithm
├── storage/                # Redis store, in-memory store, errors
├── lua/                    # atomic Redis scripts
├── lib/                    # Redis client, circuit breaker, script loader
├── metrics/                # Prometheus registry and middleware
├── loadtest/               # k6 scripts
├── test/                   # unit tests
├── nginx/  monitoring/     # infrastructure config
├── Dockerfile
└── docker-compose.yml
```

**Technology:** Node.js 24, Express 5, Redis, Lua, Nginx, Docker Compose, Prometheus, Grafana, k6, Node's built-in test runner.

## License

ISC
