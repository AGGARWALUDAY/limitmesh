const MAX_TEST_IDENTITY_LENGTH = 128;

function getClientKey(req) {
  const testIdentity = req.get("X-Test-IP");

  // Allow custom test identity only in explicitly enabled environments
  if (
    process.env.ALLOW_TEST_IDENTITY === "true" &&
    testIdentity !== undefined
  ) {
    const identity = testIdentity.trim();

    if (
      identity.length === 0 ||
      Buffer.byteLength(identity, "utf8") > MAX_TEST_IDENTITY_LENGTH
    ) {
      const error = new Error("X-Test-IP must contain 1 to 128 bytes");

      error.status = 400;
      error.statusCode = 400;

      throw error;
    }

    return identity;
  }

  // Normal operation: use the actual client IP
  return req.ip;
}

module.exports = getClientKey;
