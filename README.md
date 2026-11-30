# LimitMesh — Distributed Rate Limiter

LimitMesh is a distributed rate-limiting service built with Node.js, Express, Redis and Lua. It supports four rate-limiting algorithms and uses shared Redis state to enforce limits across multiple application instances.

The project focuses on atomic request handling, distributed state, failure handling and monitoring.

## Features

- Four algorithms: Fixed Window, Sliding Window Log, Sliding Window Counter and Token Bucket.
- Shared Redis storage across two Express instances.
- Atomic rate-limit operations using Redis Lua scripts.
- Nginx load balancing.
- Circuit breaker with configurable fail-open and fail-closed modes.
- Rate-limit response headers.
- Prometheus metrics and Grafana monitoring.
- Docker Compose setup.

## Use Cases

- **Public APIs:** Limit the number of requests a client can make within a configured time window to prevent excessive API usage
- **Distributed applications:** Share rate-limit state across multiple application instances using Redis.
- **Login and Authentication Endpoints:** Reduce repeated login or authentication requests from the same client to help protect authentication services from automated request abuse
- **Service resilience:** Define how requests behave when Redis becomes unavailable using fail-open or fail-closed modes.

## Architecture

```mermaid
flowchart TD
    C[Client] --> N[Nginx]
    N --> A1[Express App 1]
    N --> A2[Express App 2]
    A1 --> R[Redis + Lua Scripts]
    A2 --> R
    A1 --> P[Prometheus]
    A2 --> P
    P --> G[Grafana]
```

Both application instances use the same Redis service. Each rate-limit decision is performed by an atomic Lua script, avoiding race conditions between separate read and update operations.

## Rate-limiting algorithms

| Algorithm              | Approach                                         | Trade-off                                                         |
| ---------------------- | ------------------------------------------------ | ----------------------------------------------------------------- |
| Fixed Window           | Redis counter with expiry                        | Simple and low overhead, but allows boundary bursts.              |
| Sliding Window Log     | Sorted set of request timestamps                 | Exact rolling-window enforcement, but stores individual requests. |
| Sliding Window Counter | Weighted previous and current window counts      | Lower storage overhead, but approximate enforcement.              |
| Token Bucket           | Token count and refill timestamp stored in Redis | Allows controlled bursts with a sustained refill rate.            |

Each algorithm has its own strategy and Lua script.

## Tech stack

Node.js 24, Express 5, Redis, Lua, Nginx, Docker Compose, Prometheus, Grafana and k6.

## Getting started

### Requirements

- Git
- Docker Desktop with Docker Compose
- Node.js 24 and npm (for unit tests)
- k6 (for load testing)

### 1. Clone the repository

```bash
git clone https://github.com/AGGARWALUDAY/limitmesh.git
cd limitmesh
```

### 2. Start the application

```bash
docker compose up --build -d
docker compose ps
```

This starts Nginx, two application instances, Redis, Prometheus and Grafana.

### 3. Send a request

```bash
curl http://localhost:8080/
```

Expected response:

```text
Request passed through rate limiter
```

The default configuration is Sliding Window Log with a limit of 5 requests per 60 seconds.

### 4. Test rate-limit enforcement

In PowerShell:

```powershell
$env:ALLOW_TEST_IDENTITY = "true"

docker compose up -d --force-recreate app1 app2

$clientId = "demo-$([guid]::NewGuid())"

1..6 | ForEach-Object {
    curl.exe -s -o NUL -w "%{http_code}`n" `
      -H "X-Test-IP: $clientId" `
      http://localhost:8080/
}
```

Expected output:

```text
200
200
200
200
200
429
```

The `X-Test-IP` header is intended only for testing and is disabled by default.

## Configuration

Docker Compose provides default values, so a `.env` file is not required to start the application.

To customize the configuration, create a `.env` file in the project root:

```env
RATE_LIMIT_ALGORITHM=sliding-window-log
RATE_LIMIT_LIMIT=5
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_FAIL_MODE=closed

ALLOW_TEST_IDENTITY=false

TOKEN_BUCKET_CAPACITY=5
TOKEN_BUCKET_REFILL_RATE=5
TOKEN_BUCKET_REFILL_WINDOW_MS=60000
```

| Variable                        | Default              | Description                                 |
| ------------------------------- | -------------------- | ------------------------------------------- |
| `RATE_LIMIT_ALGORITHM`          | `sliding-window-log` | Selected algorithm.                         |
| `RATE_LIMIT_LIMIT`              | `5`                  | Request limit.                              |
| `RATE_LIMIT_WINDOW_MS`          | `60000`              | Window duration in milliseconds.            |
| `RATE_LIMIT_FAIL_MODE`          | `closed`             | Redis failure behavior: `open` or `closed`. |
| `ALLOW_TEST_IDENTITY`           | `false`              | Enables the test identity header.           |
| `TOKEN_BUCKET_CAPACITY`         | `5`                  | Maximum bucket capacity.                    |
| `TOKEN_BUCKET_REFILL_RATE`      | `5`                  | Tokens added per refill window.             |
| `TOKEN_BUCKET_REFILL_WINDOW_MS` | `60000`              | Refill window in milliseconds.              |

After changing configuration, recreate the application containers:

```powershell
docker compose up -d --force-recreate app1 app2
```

Docker Compose connects the application containers to Redis using `redis://redis:6379`.

## HTTP endpoints

| Method | Endpoint   | Description                        |
| ------ | ---------- | ---------------------------------- |
| GET    | `/`        | Sample rate-limited route.         |
| GET    | `/test`    | Another sample rate-limited route. |
| GET    | `/metrics` | Prometheus metrics endpoint.       |

### Response codes

| Status | Meaning                                |
| ------ | -------------------------------------- |
| `200`  | Request allowed.                       |
| `429`  | Rate limit exceeded.                   |
| `503`  | Redis unavailable in fail-closed mode. |

### Response headers

- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `X-RateLimit-Last-Request`
- `X-RateLimit-Reset`
- `X-RateLimit-Reset-Time`
- `Retry-After`

Human-readable timestamps use the `Asia/Kolkata` time zone.

## Failure handling

Redis operations are protected by a circuit breaker.

| State     | Behavior                                  |
| --------- | ----------------------------------------- |
| CLOSED    | Normal Redis operations.                  |
| OPEN      | Requests fail fast without calling Redis. |
| HALF_OPEN | One probe request checks Redis recovery.  |

The breaker opens after three storage failures and waits ten seconds before allowing a recovery probe.

Two failure modes are supported:

- **Fail-closed:** returns `503` when Redis is unavailable.
- **Fail-open:** allows the request to continue when Redis is unavailable.

Each application instance maintains its own circuit breaker.

## Monitoring

Prometheus scrapes both application instances every 15 seconds.

- Grafana: http://localhost:3001
- Prometheus: http://localhost:9090

Add a Prometheus data source in Grafana using:

```text
http://prometheus:9090
```
### Grafana Dashboard

![LimitMesh Grafana Dashboard](screenshots/grafana-dashboard.png)


### Custom metrics

| Metric                                       | Description                                         |
| -------------------------------------------- | --------------------------------------------------- |
| `limitmesh_requests_total`                   | Requests grouped by algorithm and outcome.          |
| `limitmesh_rate_limit_rejections_total`      | Rate-limit rejections.                              |
| `limitmesh_redis_errors_total`               | Redis errors by operation.                          |
| `limitmesh_redis_operation_duration_seconds` | Redis operation latency.                            |
| `limitmesh_circuit_breaker_state`            | Circuit state: 0 = CLOSED, 1 = HALF_OPEN, 2 = OPEN. |

Standard Node.js process metrics are also collected.

## Testing

### Unit tests

```bash
npm ci
npm test
```

### k6 tests

Start the Docker Compose stack first. Enforcement tests use the test identity header and expect a limit of 5.

```powershell
$env:ALLOW_TEST_IDENTITY = "true"
$env:RATE_LIMIT_ALGORITHM = "sliding-window-log"
$env:RATE_LIMIT_LIMIT = "5"
$env:RATE_LIMIT_WINDOW_MS = "60000"

docker compose up -d --force-recreate app1 app2
```

Run the test scenarios:

```bash
k6 run loadtest/smoke.js
k6 run loadtest/enforcement.js
k6 run loadtest/atomic-concurrency.js
k6 run loadtest/normal-load.js
k6 run loadtest/burst.js
k6 run loadtest/stress.js
```

The concurrency test sends 160 requests using one shared client identity. With a limit of 5, it expects 5 accepted requests and 155 rejected requests.

## High-load benchmark

The separate benchmark script is:

```text
loadtest/algorithm-benchmark-high.js
```

Test configuration:

| Setting           |                       Value |
| ----------------- | --------------------------: |
| Target rate       |         100 requests/second |
| Duration          |                  60 seconds |
| Pre-allocated VUs |                          20 |
| Maximum VUs       |                          50 |
| Expected requests | Approximately 6,000 per run |

For the comparison, rate limits were set high enough to avoid quota rejections:

```powershell
$env:ALLOW_TEST_IDENTITY = "true"
$env:RATE_LIMIT_LIMIT = "10000"
$env:RATE_LIMIT_WINDOW_MS = "60000"
$env:RATE_LIMIT_FAIL_MODE = "closed"

$env:TOKEN_BUCKET_CAPACITY = "10000"
$env:TOKEN_BUCKET_REFILL_RATE = "10000"
$env:TOKEN_BUCKET_REFILL_WINDOW_MS = "60000"
```

Example: run Fixed Window and save the summary:

```powershell
$env:RATE_LIMIT_ALGORITHM = "fixed-window"

docker compose up -d --force-recreate app1 app2

k6 run --summary-export="benchmarks/high-load/fixed-window-run1.json" `
  loadtest/algorithm-benchmark-high.js
```

Run the same benchmark for the other algorithms by changing `RATE_LIMIT_ALGORITHM` and the output filename.

### Results

Median of three successful 60-second runs per algorithm at a target rate of 100 requests per second.

| Algorithm              | Median average latency | Median p95 | Median p99 |
| ---------------------- | ---------------------: | ---------: | ---------: |
| Fixed Window           |                4.42 ms |    8.43 ms |   20.11 ms |
| Sliding Window Log     |                4.97 ms |    8.39 ms |   14.31 ms |
| Sliding Window Counter |                5.08 ms |    9.09 ms |   16.93 ms |
| Token Bucket           |                5.01 ms |    8.34 ms |   14.86 ms |

All selected runs completed with zero HTTP failures and zero dropped iterations.

These are local end-to-end measurements through Nginx, Express, middleware and Redis. They are not production capacity figures.

An initial exploratory Sliding Window Log run reported HTTP failures; three subsequent runs passed. The cause of the initial result was not conclusively identified.

## Project structure

```text
limitmesh/
├── benchmarks/
│   └── high-load/
├── lib/
├── loadtest/
├── lua/
├── metrics/
├── middleware/
├── monitoring/
├── nginx/
├── storage/
├── strategies/
├── test/
├── utils/
├── Dockerfile
├── docker-compose.yml
├── package.json
└── server.js
```

## Stopping the application

Stop the containers:

```bash
docker compose down
```

To also delete the Redis, Prometheus and Grafana data volumes:

```bash
docker compose down -v
```

The second command permanently removes data stored in those volumes.
