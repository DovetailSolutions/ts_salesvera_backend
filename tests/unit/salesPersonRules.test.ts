import { test } from "node:test";
import assert from "node:assert/strict";
import { decideSalesPerson, parseSalesPersonId } from "../../src/modules/salesOrder/salesPerson.rules";

const emp = (id: number, role = "employee", status = "active") => ({ id, role, status });

test("sales person: default and self are the caller", () => {
  assert.equal(parseSalesPersonId(undefined), null);
  assert.equal(parseSalesPersonId(""), null);
  assert.equal(parseSalesPersonId("5"), 5);
  assert.throws(() => parseSalesPersonId("abc"), /must be a user id/);
  assert.equal(decideSalesPerson("employee", 5, null, new Set(), null), 5);
  assert.equal(decideSalesPerson("employee", 5, 5, new Set(), null), 5);
  assert.equal(decideSalesPerson("manager", 4, null, new Set([5]), null), 4);
});

test("sales person: admin / manager may pick someone in scope", () => {
  assert.equal(decideSalesPerson("admin", 3, 5, new Set([5]), emp(5)), 5);
  assert.equal(decideSalesPerson("user", 2, 4, new Set([4]), emp(4, "manager")), 4);
  assert.equal(decideSalesPerson("manager", 4, 5, new Set([5]), emp(5)), 5);
});

test("sales person: refused outside scope, for employees, inactive or non-sales roles", () => {
  assert.throws(() => decideSalesPerson("employee", 5, 6, new Set([6]), emp(6)), /only create sale orders for yourself/);
  assert.throws(() => decideSalesPerson("manager", 4, 9, new Set([5]), emp(9)), /isn't in your team/);
  assert.throws(() => decideSalesPerson("admin", 3, 9, new Set([9]), null), /isn't in your team/);
  assert.throws(() => decideSalesPerson("admin", 3, 5, new Set([5]), emp(5, "employee", "inactive")), /isn't active/);
  assert.throws(() => decideSalesPerson("admin", 3, 7, new Set([7]), emp(7, "admin")), /employee or a manager/);
});
