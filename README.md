# LimitMesh — Distributed Rate Limiter

LimitMesh is a distributed rate-limiting service built with **Node.js, Express, Redis, and Redis Lua scripts**. It applies request limits using shared Redis state, so multiple Express instances can enforce the same client quota while Nginx distributes incoming traffic.

The project implements four rate-limiting algorithms, a Redis circuit breaker, configurable failure behavior, Prometheus metrics, and k6 test scenarios.

> **Project scope:** This repository is a working service prototype with sample HTTP routes (`/` and `/test`). It is not currently a published SDK, API gateway product, or multi-tenant rate-limit management platform.

## Contents

- [Architecture](#architecture)
- [Request lifecycle](#request-lifecycle)
- [Rate-limiting algorithms](#rate-limiting-algorithms)
- [Technology stack](#technology-stack)
- [Repository structure](#repository-structure)
- [Run with Docker Compose](#run-with-docker-compose)
- [Configuration](#configuration)
- [HTTP endpoints and response headers](#http-endpoints-and-response-headers)
- [Monitoring](#monitoring)
- [Testing](#testing)
- [Local benchmark results](#local-benchmark-results)
- [Failure handling](#failure-handling)
- [Design decisions and trade-offs](#design-decisions-and-trade-offs)
- [Current limitations and production hardening](#current-limitations-and-production-hardening)
- [Interview discussion points](#interview-discussion-points)

## Architecture

```mermaid
flowchart TD
    C[Client applications] --> N[Nginx reverse proxy and load balancer]
    N --> A1[Express App 1]
    N --> A2[Express App 2]
    A1 --> M[Rate Limiter Middleware]
    A2 --> M
    M --> S[Select configured algorithm]
    S --> F[Fixed Window]
    S --> L[Sliding Window Log]
    S --> SC[Sliding Window Counter]
    S --> T[Token Bucket]
    F --> R[(Shared Redis)]
    L --> R
    SC --> R
    T --> R
    R --> Lua[Atomic Redis Lua operations]
    Lua --> D{Rate-limit decision}
    D -->|Allowed| OK[Continue to Express route: HTTP 200]
    D -->|Quota exceeded| TooMany[HTTP 429]
    D -->|Redis unavailable and fail-closed| Unavailable[HTTP 503]
    A1 -. metrics .-> P[Prometheus]
    A2 -. metrics .-> P
    P --> G[Grafana]
    A1 -. Redis errors .-> CB1[Circuit breaker in App 1]
    A2 -. Redis errors .-> CB2[Circuit breaker in App 2]
```

**Important:** Redis stores the shared rate-limit state. Each Express process has its own `RedisStore` and circuit-breaker instance. Prometheus scrapes the `/metrics` endpoint on both application containers.

## Request lifecycle

1. A client sends an HTTP request to Nginx on port `8080`.
2. Nginx forwards the request to one of the two Express application containers.
3. The rate-limiter middleware identifies the client using the `X-Test-IP` header when supplied, otherwise `req.ip`.
4. The configured strategy runs its Redis Lua script. The script checks and updates the relevant state atomically.
5. The middleware either calls `next()` or returns a rate-limit/failure response.
6. The response includes rate-limit headers when the strategy has produced a decision.

## Rate-limiting algorithms

Select one algorithm with `RATE_LIMIT_ALGORITHM`.

| Algorithm | How it works | Main trade-off |
|---|---|---|
| `fixed-window` | Counts requests in a fixed time bucket. Redis stores the counter with a key expiry. | Low memory and simple, but requests can bunch around window boundaries. |
| `sliding-window-log` | Stores request timestamps in a Redis sorted set, removes expired entries, and counts requests inside the rolling window. | Accurate rolling-window enforcement, but stores individual request entries. |
| `sliding-window-counter` | Combines the current-window count with a weighted previous-window count to estimate usage in the rolling window. | Lower memory use than a request log, but the count is an estimate. |
| `token-bucket` | Starts with a bucket of tokens, consumes one token per request, and replenishes tokens over time up to the configured capacity. | Supports controlled bursts and a sustained refill rate; capacity and refill settings both matter. |

Each algorithm has a corresponding Lua script in `lua/`. Redis executes each script atomically, preventing concurrent application instances from interleaving the read/check/update operation for the same key.

## Technology stack

- **Runtime and backend:** Node.js 24, Express 5
- **Shared state:** Redis
- **Atomic operations:** Redis Lua scripts
- **Traffic distribution:** Nginx
- **Containers:** Docker, Docker Compose
- **Metrics:** Prometheus client and Prometheus
- **Dashboards:** Grafana
- **Load and concurrency testing:** k6
- **Automated tests:** Node.js built-in test runner

## Repository structure

```text
.
├── lib/
│   ├── circuitBreaker.js       # Redis dependency circuit breaker
│   ├── redisClient.js          # Redis client and reconnect strategy
│   └── redisScripts.js         # Loads and executes Lua scripts
├── loadtest/
│   ├── algorithm-benchmark.js
│   ├── atomic-concurrency.js
│   ├── burst.js
│   ├── enforcement.js
│   ├── normal-load.js
│   ├── smoke.js
│   └── stress.js
├── lua/
│   ├── fixedWindow.lua
│   ├── slidingWindowCounter.lua
│   ├── slidingWindowLog.lua
│   └── tokenBucket.lua
├── metrics/
│   ├── metricsMiddleware.js
│   └── registry.js
├── middleware/
│   └── RateLimiter.js          # Validates options and selects strategy
├── monitoring/
│   └── prometheus.yml
├── nginx/
│   └── nginx.conf
├── storage/
│   ├── errors.js
│   ├── index.js
│   ├── memoryStore.js
│   └── redisStore.js
├── strategies/
│   ├── fixedWindow.js
│   ├── index.js
│   ├── slidingWindowCounter.js
│   ├── slidingWindowLog.js
│   └── tokenBucket.js
├── test/
│   ├── circuitBreaker.test.js
│   ├── configValidation.test.js
│   ├── memoryStore.test.js
│   └── slidingWindowLogTest.js
├── Dockerfile
├── docker-compose.yml
└── server.js
```

## Run with Docker Compose

### Prerequisites

- Git
- Docker Desktop with Docker Compose
- `curl` (or `curl.exe` in Windows PowerShell)
- k6, only if you want to run the load tests

### 1. Clone the repository

```bash
git clone https://github.com/AGGARWALUDAY/LimitMesh.git
cd LimitMesh
```

### 2. Start the services

```bash
docker compose up --build -d
```

This starts Nginx, two Express application instances, Redis, Prometheus, and Grafana. Docker Compose waits for Redis to pass its health check before starting the application containers.

### 3. Check the containers

```bash
docker compose ps
```

View application logs:

```bash
docker compose logs -f app1 app2
```

The application logs the active rate-limiting algorithm and Redis connection status.

### 4. Send a request

The default configuration is `sliding-window-log`, with a limit of five requests per 60-second window.

```bash
curl -i -H "X-Test-IP: demo-client-1" http://localhost:8080/
```

Repeat the command using the same `X-Test-IP` value. With the default configuration, the first five requests should be allowed and subsequent requests in the active window should receive `429 Too Many Requests`.

Use a different test identity to simulate another client:

```bash
curl -i -H "X-Test-IP: demo-client-2" http://localhost:8080/test
```

### 5. Open the monitoring interfaces

| Service | URL | Purpose |
|---|---|---|
| LimitMesh via Nginx | `http://localhost:8080` | Sample request routes |
| Prometheus | `http://localhost:9090` | Query collected metrics |
| Grafana | `http://localhost:3001` | Build dashboards from Prometheus data |

Prometheus is bound to the local host interface in the Compose configuration. Grafana is started with persistent storage; configure a Prometheus data source in Grafana using `http://prometheus:9090` as the URL from inside the Compose network.

### 6. Stop the services

```bash
docker compose down
```

To also delete the persistent Redis, Prometheus, and Grafana volumes, use `docker compose down -v`. This removes stored data.

## Configuration

Create a `.env` file in the project root. Docker Compose reads these values when it creates the application containers.

```env
# Choose: fixed-window, sliding-window-log,
# sliding-window-counter, token-bucket
RATE_LIMIT_ALGORITHM=sliding-window-log

# Used by the three window-based algorithms
RATE_LIMIT_LIMIT=5
RATE_LIMIT_WINDOW_MS=60000

# Redis failure behavior: open or closed
RATE_LIMIT_FAIL_MODE=closed

# Used by token-bucket
TOKEN_BUCKET_CAPACITY=5
TOKEN_BUCKET_REFILL_RATE=5
TOKEN_BUCKET_REFILL_WINDOW_MS=60000
```

After changing configuration, recreate the application containers so they receive the new environment values:

```bash
docker compose up -d --build --force-recreate app1 app2
```

### Configuration reference

| Variable | Default | Description |
|---|---:|---|
| `RATE_LIMIT_ALGORITHM` | `sliding-window-log` | Strategy used by the middleware. |
| `RATE_LIMIT_LIMIT` | `5` | Request limit for fixed-window and sliding-window strategies. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Window duration in milliseconds. |
| `RATE_LIMIT_FAIL_MODE` | `closed` | Behavior when Redis storage is unavailable: `open` or `closed`. |
| `TOKEN_BUCKET_CAPACITY` | `5` | Maximum number of tokens held by the bucket. |
| `TOKEN_BUCKET_REFILL_RATE` | `5` | Number of tokens replenished over the refill window. |
| `TOKEN_BUCKET_REFILL_WINDOW_MS` | `60000` | Time interval, in milliseconds, for the refill rate. |

For example, a token bucket configured with capacity `10`, refill rate `5`, and refill window `60000` starts with up to 10 tokens and replenishes at 5 tokens per minute, up to the capacity.

## HTTP endpoints and response headers

| Method | Path | Behavior |
|---|---|---|
| `GET` | `/` | Returns `Request passed through rate limiter` when allowed. |
| `GET` | `/test` | Returns `Hello World` when allowed. |
| `GET` | `/metrics` | Exposes Prometheus metrics; this route is mounted before the rate limiter. |

### Status codes

- `200 OK` — request passed the rate limiter and reached the route.
- `429 Too Many Requests` — the configured quota has been exceeded.
- `503 Service Unavailable` — Redis is unavailable and `RATE_LIMIT_FAIL_MODE=closed`.

### Rate-limit headers

The middleware sets the following headers when it receives a rate-limit decision:

| Header | Meaning |
|---|---|
| `X-RateLimit-Limit` | Configured limit (or token-bucket capacity). |
| `X-RateLimit-Remaining` | Remaining requests/tokens reported by the strategy. |
| `X-RateLimit-Last-Request` | Last request timestamp formatted for `Asia/Kolkata`. |
| `X-RateLimit-Reset` | Reset timestamp as Unix time in seconds. |
| `X-RateLimit-Reset-Time` | Reset timestamp formatted for `Asia/Kolkata`. |
| `Retry-After` | Retry delay in seconds, included when the strategy reports a positive delay. |

## Monitoring

The application exposes `/metrics` on each Express instance. Prometheus is configured to scrape both `app1:3000` and `app2:3000` every 15 seconds.

Project metrics include:

| Metric | Type | Purpose |
|---|---|---|
| `limitmesh_requests_total` | Counter | Requests by algorithm and outcome (`allowed`, `rejected`, `error`). |
| `limitmesh_rate_limit_rejections_total` | Counter | Requests rejected by the rate limiter. |
| `limitmesh_redis_errors_total` | Counter | Redis storage errors by operation. |
| `limitmesh_redis_operation_duration_seconds` | Histogram | Redis operation duration by operation. |
| `limitmesh_circuit_breaker_state` | Gauge | Circuit state: `0=CLOSED`, `1=HALF_OPEN`, `2=OPEN`. |

Default Node.js process metrics are also collected. The `/metrics` scrape itself is excluded from the application request counters.

## Testing

### Unit tests

Install dependencies and run the automated Node.js tests:

```bash
npm ci
npm test
```

The `npm test` script runs files matching `test/*.test.js` using Node's built-in test runner.

### k6 tests

Start the Docker Compose stack before running the k6 scripts. Run these from the repository root:

```bash
k6 run loadtest/smoke.js
k6 run loadtest/enforcement.js
k6 run loadtest/atomic-concurrency.js
k6 run loadtest/normal-load.js
k6 run loadtest/burst.js
k6 run loadtest/stress.js
```

The scripts cover:

- **Smoke test:** checks basic request flow, Nginx forwarding, and rate-limit headers.
- **Enforcement test:** uses a separate client identity per virtual user and checks the expected allowed/rejected split for a limit of five.
- **Atomic concurrency test:** sends concurrent requests using one shared client identity and checks that only five requests are accepted out of 160 when the limit is five.
- **Normal-load, burst, and stress tests:** exercise traffic patterns and check response validity, latency thresholds, and dropped iterations.

The included `loadtest/algorithm-benchmark.js` runs a 30-second constant-arrival-rate test at 10 iterations per second. For a comparative benchmark, configure a sufficiently high limit first (for example, `RATE_LIMIT_LIMIT=1000`; for token bucket also set capacity and refill rate to `1000`), then run the script separately for each algorithm. Repeat each run and compare the same metrics under the same environment.

Example:

```bash
k6 run loadtest/algorithm-benchmark.js
```

The concurrency and enforcement scripts expect a request limit of five. Restore that configuration before running those tests if you changed it for benchmarking.

## Local benchmark results

The following are the median results from the local comparison runs recorded during development. Each run used the repository's 30-second, 10-iterations-per-second benchmark scenario, with three runs per algorithm.

| Algorithm | Median average latency | Median P95 | Median P99 |
|---|---:|---:|---:|
| Fixed Window | 6.52 ms | 12.52 ms | 26.74 ms |
| Sliding Window Log | 6.59 ms | 10.33 ms | 14.11 ms |
| Sliding Window Counter | 6.21 ms | 10.60 ms | 17.11 ms |
| Token Bucket | 5.86 ms | 9.28 ms | 14.61 ms |

These figures are a **local baseline at approximately 10 requests per second**, not a production capacity claim. They include the request path through Nginx and Express to Redis and are affected by the host machine, Docker, and background load. At this low request rate the latency differences are small; the results do not establish one universally best algorithm.

The atomic concurrency scenario was also run with 20 virtual users making 8 requests each using the same client identity: 5 requests were accepted, 155 were rejected, and no unexpected status was recorded in that run.

## Failure handling

The Redis store wraps Redis operations with a circuit breaker. Its current implementation uses:

- Failure threshold: 3 storage failures.
- Reset timeout: 10,000 ms.
- `CLOSED`: normal Redis operations.
- `OPEN`: requests fail fast while the reset timeout has not elapsed.
- `HALF_OPEN`: one request is allowed to probe whether Redis has recovered.

The failure policy is configurable:

- **Fail-open (`RATE_LIMIT_FAIL_MODE=open`):** if Redis storage is unavailable, the middleware allows the request to continue. Availability is favored, but the rate limit cannot be guaranteed during the outage.
- **Fail-closed (`RATE_LIMIT_FAIL_MODE=closed`):** if Redis storage is unavailable, the middleware returns `503 Service Unavailable`. Rate-limit protection is favored, but legitimate traffic is blocked during the outage.

The circuit breaker is maintained independently by each application process; it is not a distributed circuit breaker shared through Redis.
