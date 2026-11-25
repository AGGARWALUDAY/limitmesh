const express = require("express");
const createRateLimiter = require("./middleware/RateLimiter.js");
const { connectRedis } = require("./lib/redisClient");

const app = express();
app.set("trust proxy", 1);
const PORT = 3000;
const metricsMiddleware = require("./metrics/metricsMiddleware");
const { registry } = require("./metrics/registry");

// Rate limiter configuration from environment variables
const algorithm = process.env.RATE_LIMIT_ALGORITHM || "sliding-window-log";

const limit = Number(process.env.RATE_LIMIT_LIMIT || 5);
const window = Number(process.env.RATE_LIMIT_WINDOW_MS || 60000);
const failMode = process.env.RATE_LIMIT_FAIL_MODE || "closed";

// Build algorithm-specific configuration
const rateLimiterOptions = {
  algorithm,
  failMode,
};

if (algorithm === "token-bucket") {
  Object.assign(rateLimiterOptions, {
    capacity: Number(process.env.TOKEN_BUCKET_CAPACITY || limit),
    refillRate: Number(process.env.TOKEN_BUCKET_REFILL_RATE || limit),
    refillWindow: Number(process.env.TOKEN_BUCKET_REFILL_WINDOW_MS || window),
  });
} else {
  Object.assign(rateLimiterOptions, {
    limit,
    window,
  });
}

console.log(`Active rate-limiting algorithm: ${algorithm}`);

const rateLimiter = createRateLimiter(rateLimiterOptions);
app.use(metricsMiddleware(algorithm));

// Prometheus metrics endpoint
app.get("/metrics", async (req, res, next) => {
  try {
    const metrics = await registry.metrics();

    res.set("Content-Type", registry.contentType);
    res.end(metrics);
  } catch (error) {
    next(error);
  }
});

app.use(rateLimiter);

app.get("/", (req, res) => {
  res.status(200).send("Request passed through rate limiter");
});
app.get("/test", (req, res) => {
  res.status(200).send("Hello World");
});

function startServer() {
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });

  connectRedis().catch((error) => {
    console.error("Initial Redis connection failed:", error.message);
  });
}

startServer();
