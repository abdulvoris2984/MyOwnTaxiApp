/**
 * Smoke-нагрузочный тест для Grafana k6 (Фаза 13, открытая модель нагрузки).
 * Запуск: k6 run scripts/load/k6-smoke.js -e BASE_URL=http://127.0.0.1:3000
 */
import { check } from "k6";
import http from "k6/http";

export const options = {
  scenarios: {
    open_meta_and_geo: {
      executor: "constant-arrival-rate",
      rate: 25,
      timeUnit: "1s",
      duration: "30s",
      preAllocatedVUs: 10,
      maxVUs: 50,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<150", "p(99)<400"],
  },
};

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:3000";

export default function () {
  const res = http.get(`${BASE_URL}/api/v1/meta`);
  check(res, {
    "meta status is 200": (r) => r.status === 200,
  });

  const areas = http.get(`${BASE_URL}/api/v1/geo/service-areas`);
  check(areas, {
    "service-areas status is 200": (r) => r.status === 200,
  });
}
