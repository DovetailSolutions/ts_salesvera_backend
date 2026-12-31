import { test } from "node:test";
import assert from "node:assert/strict";
import { parseServicePeriod, servicePeriodToSave, SERVICE_PERIODS } from "../../src/modules/inventory/servicePeriod.rules";

test("parse: the four periods, any case", () => {
  assert.deepEqual([...SERVICE_PERIODS], ["monthly", "quarterly", "half_yearly", "yearly"]);
  assert.equal(parseServicePeriod("Monthly"), "monthly");
  assert.equal(parseServicePeriod(" half_yearly "), "half_yearly");
});

test("parse: not sent vs cleared", () => {
  assert.equal(parseServicePeriod(undefined), undefined);
  assert.equal(parseServicePeriod(""), null);
  assert.equal(parseServicePeriod(null), null);
  assert.equal(parseServicePeriod("null"), null);
});

test("parse: anything else is refused", () => {
  assert.throws(() => parseServicePeriod("weekly"), /servicePeriod must be/);
  assert.throws(() => parseServicePeriod("6 months"), /servicePeriod must be/);
});

test("save: a service keeps what was sent", () => {
  assert.equal(servicePeriodToSave("service", "yearly"), "yearly");
  assert.equal(servicePeriodToSave("service", undefined, "monthly"), undefined, "not sent: unchanged");
  assert.equal(servicePeriodToSave("service", null, "monthly"), null, "cleared");
});

test("save: a product never has a period", () => {
  assert.throws(() => servicePeriodToSave("product", "monthly"), /Only a service/);
  assert.equal(servicePeriodToSave("product", undefined, "quarterly"), null, "switched to product: cleared");
  assert.equal(servicePeriodToSave("product", undefined, null), undefined, "nothing to clear");
  assert.equal(servicePeriodToSave(null, null, null), undefined);
});
