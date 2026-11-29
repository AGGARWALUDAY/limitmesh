
-- KEYS[1] = rate limiter key
-- ARGV[1] = request limit
-- ARGV[2] = window duration in milliseconds

local key = KEYS[1]

local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])

-- Get current time from Redis so all app instances
-- use the same clock.
local time = redis.call("TIME")

local currentTime =
    tonumber(time[1]) * 1000 +
    math.floor(tonumber(time[2]) / 1000)

-- Validate inputs
if not limit or limit <= 0 or
   not window or window <= 0 or
   not currentTime or currentTime <= 0 then
    return redis.error_reply(
        "Invalid sliding window counter configuration"
    )
end

-- Read existing state from Redis
local values = redis.call(
    "HMGET",
    key,
    "currentWindowStart",
    "currentCount",
    "previousCount"
)

local currentWindowStart = tonumber(values[1])
local currentCount = tonumber(values[2])
local previousCount = tonumber(values[3])

-- Initialize state for a new client
if not currentWindowStart then
    currentWindowStart = currentTime
    currentCount = 0
    previousCount = 0
end

-- Calculate elapsed time
local timePassed = currentTime - currentWindowStart

-- Handle window rollover
if timePassed >= window then
    local windowsElapsed = math.floor(timePassed / window)

    if windowsElapsed == 1 then
        previousCount = currentCount
    else
        previousCount = 0
    end

    currentCount = 0

    currentWindowStart =
        currentWindowStart + (windowsElapsed * window)
end

-- Calculate time elapsed in current window
local timeIntoCurrentWindow =
    currentTime - currentWindowStart

-- Calculate previous window's weight
local previousWindowWeight =
    (window - timeIntoCurrentWindow) / window

previousWindowWeight = math.max(
    0,
    math.min(1, previousWindowWeight)
)

-- Estimate requests in the sliding window
local estimatedCount =
    (previousCount * previousWindowWeight) + currentCount

-- Calculate reset time
local resetTime = currentWindowStart + window

-- Reject if the estimated count has reached the limit
if estimatedCount >= limit then

    local retryAfter = math.ceil(
        math.max(0, (resetTime - currentTime) / 1000)
    )

    -- Persist state even when the request is rejected
    redis.call(
        "HSET",
        key,
        "currentWindowStart", currentWindowStart,
        "currentCount", currentCount,
        "previousCount", previousCount
    )

    redis.call("PEXPIRE", key, window * 2)

    -- Return six values matching lib/redisScripts.js
    return {
        0,
        estimatedCount,
        0,
        resetTime,
        retryAfter,
        currentTime
    }
end

-- Allow request and increment current counter
currentCount = currentCount + 1

-- Calculate remaining requests
local remaining = math.max(
    0,
    math.floor(limit - estimatedCount - 1)
)

-- Save updated state
redis.call(
    "HSET",
    key,
    "currentWindowStart", currentWindowStart,
    "currentCount", currentCount,
    "previousCount", previousCount
)

redis.call("PEXPIRE", key, window * 2)

-- Return six values matching lib/redisScripts.js
return {
    1,
    estimatedCount,
    remaining,
    resetTime,
    0,
    currentTime
}
