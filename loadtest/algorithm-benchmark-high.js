import http from "k6/http";
import { check } from "k6";

const runId = Date.now();

function hasHeader(headers, expectedName) {
  return Object.keys(headers).some(
    (name) => name.toLowerCase() === expectedName.toLowerCase()
  );
}

export const options = {
  scenarios: {
    high_load_benchmark: {
      executor: "constant-arrival-rate",
      rate: 100,
      timeUnit: "1s",
      duration: "60s",
      preAllocatedVUs: 20,
      maxVUs: 50,
    },
  },

  thresholds: {
    checks: ["rate==1"],
    http_req_failed: ["rate==0"],
    http_req_duration: ["p(95)<200", "p(99)<500"],
    dropped_iterations: ["count==0"],
  },
};

export default function () {
  const clientId = `k6-high-${runId}-${__VU}`;

  const response = http.get("http://localhost:8080/", {
    headers: {
      "x-test-ip": clientId,
    },
  });
  if (response.status !== 200) {
    console.error(
      `Failed request: status=${response.status}, body=${String(response.body).slice(0, 200)}`
    );
  }

  check(response, {
    "status is 200": (r) => r.status === 200,
    "Nginx forwarded request": (r) => hasHeader(r.headers, "x-upstream"),
    "rate limit header exists": (r) =>
      hasHeader(r.headers, "x-ratelimit-limit"),
  });
}
