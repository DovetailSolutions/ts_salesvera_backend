# SalesVera: Sales Targets v2 & Incentives — Mobile API

Backend: `ts_salesvera_backend`, migration `0077_sales_incentives`.
This document adds to `docs/sales-target-mobile-api.md`. Everything in that document still works the same way.

The mobile app uses the `/api` prefix. The web uses `/admin`. Paths and rules are the same on both.

---

## 0. Conventions (read first)

| Item | Rule |
|---|---|
| Auth | `Authorization: Bearer <accessToken>` from `POST /api/login` |
| Envelope | `{ "success": bool, "code": <http status>, "message": "...", "data": { ... } }` |
| Errors | HTTP 400 / 403 / 404 / 409. `data.code` is a machine code (see §9). `data.field` names the input field when there is one. |
| Money | Rupees as JSON numbers with at most 2 decimals (`10476.19`). The server calculates in integer paise. **Do not do money maths on the phone.** Show the values the server returns. |
| Sales amount | **Net, before GST.** That is the line value after line discounts, minus the order discount's pre-GST share. `amountBasis: "net_pre_gst"` is on every target and rule. Leads and quotations never count. |
| Dates | `YYYY-MM-DD` in India time (IST). Instants (rule windows, `createdAt`) are ISO-8601 UTC. |
| Permissions | All checks run on the server. Use `GET /api/sales-targets/access` only to decide which menus and buttons to show. |

> ⚠️ **Change for existing screens:** achieved amounts used to include GST. They are now net, before GST. Older targets show lower achieved figures after this release. This is expected, and the server applies it everywhere.

---

## 1. Access (which menus and buttons to show)

`GET /api/sales-targets/access`

```json
{
  "enabled": true, "role": "manager", "scope": "team",
  "canCreate": true, "canUpdate": true, "canExport": true,
  "canBulkAssign": false,
  "incentives": { "view": true, "viewTeam": true, "manage": false },
  "periodTypes": ["daily","weekly","monthly","quarterly","half_yearly","annual","yearly","custom"],
  "amountBasis": "net_pre_gst"
}
```

| Role | Default |
|---|---|
| Employee | own targets; `incentives.view` only (own statement) |
| Manager | team targets (create / edit the ones they created); incentives view + viewTeam |
| Admin / Owner | everything, including `manage` (rules, challenges, month close) and `canBulkAssign` |

---

## 2. Targets (new fields)

### 2.1 Frequencies

| periodType | `period` key | Range |
|---|---|---|
| `daily` | `2026-12-22` | that day |
| `weekly` | `2026-W52` | ISO week (Mon–Sun) |
| `monthly` | `2026-12` | calendar month |
| `quarterly` | `2026-Q3` | **FY** quarter (Q1 = Apr–Jun … Q4 = Jan–Mar) |
| `half_yearly` | `2026-H1` / `2026-H2` | FY halves: H1 = 1 Apr–30 Sep 2026, H2 = 1 Oct 2026–31 Mar 2027 |
| `annual` | `FY2026` | 1 Apr 2026–31 Mar 2027 |
| `yearly` | `2026` | calendar year (legacy; existing targets keep it) |
| `custom` | — | `startDate` + `endDate` |

### 2.2 Target row: fields added to every target response

```json
{
  "id": 412, "name": "Q4 laptops", "periodType": "annual", "periodLabel": "FY 2026-27 (Apr 2026–Mar 2027)",
  "targetType": "multi",                 // amount | orders | both | quantity | multi
  "targetAmount": 300000, "targetOrderCount": null, "targetQuantity": 40, "quantityUnit": "nos",
  "scope": "product",                    // overall | product
  "productMode": "each",                 // each | basket | null
  "products": [{ "id": 1, "name": "Dell Latitude 5440 Laptop", "unit": "nos" }],
  "amountBasis": "net_pre_gst",
  "achievedAmount": 80000, "achievedOrders": 3, "achievedQuantity": 9,
  "amountPercent": 26.67, "orderPercent": null, "quantityPercent": 22.5,
  "progressPercent": 22.5,               // the weakest of the set goals; NOT capped (130% stays 130)
  "lifecycleStatus": "ACTIVE",           // UPCOMING | ACTIVE | CLOSED | CANCELLED
  "outcome": "IN_PROGRESS",              // NOT_STARTED | IN_PROGRESS | ACHIEVED | MISSED | CANCELLED
  "band": "red",                         // red < 50% ≤ amber < 100% ≤ green
  "pace": {
    "metric": "amount", "phase": "active",
    "totalDays": 30, "elapsedDays": 10, "remainingDays": 21,
    "goal": 300000, "achieved": 80000, "remaining": 220000,
    "progressPercent": 26.67,
    "plannedDaily": 10000, "actualDaily": 8000, "requiredDaily": 10476.19,
    "expectedByToday": 100000, "aheadBy": -20000, "projected": 240000
  },
  "progressStatus": "at_risk", "status": "active"
}
```

**Pace example (from the spec, checked by unit tests).** Day 10 of 30, goal ₹3,00,000, achieved ₹80,000:
- planned ₹10,000/day, actual ₹8,000/day
- remaining ₹2,20,000, which needs ₹10,476.19/day over 21 days (today counts)
- `aheadBy` −₹20,000, i.e. ₹20,000 behind

Other pace rules:
- `requiredDaily` is `0` once the goal is achieved.
- `requiredDaily` is `null` after the target closes.
- For orders and quantity, `requiredDaily` is rounded up.

**UI rules.**
- `lifecycleStatus` decides the tab: Upcoming, Active or History.
- `outcome` decides the badge.
- `band` decides the bar colour.
- Show `progressPercent` as is. 130% is allowed.

### 2.3 Create (product-wise, quantity, several periods)

`POST /api/sales-targets` (admin, or a manager for their own team)

```json
{
  "name": "Laptop push",
  "employeeIds": [5, 9],                 // or "assignmentType": "team", "teamManagerId": 4
  "scope": "product",                    // omit / "overall" for all products
  "productIds": [1, 7],
  "productMode": "each",                 // each → one target per product; basket → one combined target
  "periodType": "monthly", "period": "2027-01",
  "targetAmount": 150000, "targetOrderCount": 5, "targetQuantity": 10
}
```

- Set at least one goal. **Every goal that is set must be reached** for `ACHIEVED`.
- `targetQuantity` needs `scope: "product"`, and every product in a basket must share one unit. Otherwise the server returns `QUANTITY_NEEDS_PRODUCTS` or `INCOMPATIBLE_UNITS`.
- Several periods in one request: `"periods": [{ "periodType": "daily", "period": "2027-01-05", "targetAmount": 20000 }, ...]` (10 at most). Each entry becomes its own target per person and per product.
- **Duplicates:** the same person, period type, overlapping dates **and the same product basis** returns 409 `DUPLICATE_TARGET` with `conflictingTargetId`. An overall target and product targets for the same month can exist together.
- A product-wise team target can't be split (400).
- Response 201: `{ created, batchId, targets: [row…] }`.

`PATCH /api/sales-targets/:id` also accepts `targetQuantity`. The products of an existing target can't change: cancel it and create a new one.

### 2.4 Product picker

`GET /api/sales-targets/options/products?search=lap&limit=50` (admin / manager)

```json
{ "products": [{ "id": 1, "name": "Dell Latitude 5440 Laptop", "unit": "nos", "rate": 68500, "category": "Electronics", "categoryId": 1, "status": "draft" }] }
```

`id` is the inventory item id. It is the same as `subCategoryId` on sale order lines.

### 2.5 Achievement chart

`GET /api/sales-targets/:id/series?granularity=daily|weekly|monthly`

The default granularity follows the period: daily for daily, weekly or monthly targets; weekly for quarterly; monthly for longer.

```json
{ "targetId": 412, "granularity": "daily",
  "goals": { "amount": 300000, "orders": null, "quantity": null, "quantityUnit": null },
  "points": [ { "key": "2026-12-01", "from": "2026-12-01", "to": "2026-12-01", "future": false,
                "amount": 12000, "orders": 1, "quantity": 2,
                "cumulativeAmount": 12000, "cumulativeOrders": 1, "cumulativeQuantity": 2,
                "plannedCumulativeAmount": 10000, "plannedCumulativeOrders": null, "plannedCumulativeQuantity": null } ] }
```

Draw `cumulativeAmount` as the achieved line and `plannedCumulativeAmount` as the even-pace line. For future buckets, `cumulative*` is `null`, so stop the achieved line there. A late cancellation shows as a negative `amount` on the day it was cancelled.

### 2.6 Owner → Manager → Employee dashboard

`GET /api/sales-targets/dashboard/hierarchy?periodType=monthly&period=2026-12` (or `from` & `to`)

- Admin: `company` totals, every manager's `teams[]`, and `unassigned[]` (eligible people under no manager).
- Manager: only their own team (`company: null`).
- Employee: 403. Use `GET /api/sales-targets/mine` instead.

```json
{ "periodType": "monthly", "from": "2026-12-01", "to": "2026-12-31",
  "company": { "targetAmount": 900000, "achievedAmount": 512000.5, "progressPercent": 56.89, "targets": 12, "achieved": 3, "missed": 0 },
  "teams": [ { "manager": { "user": { "id": 4, "name": "Amit", "role": "manager", "isSalesEligible": true }, "targets": [], "totals": {} },
               "teamTargets": [ { "id": 228, "name": "...", "progressPercent": 40.1, "band": "red", "outcome": "IN_PROGRESS" } ],
               "members": [ { "user": { "id": 5, "name": "Neha" }, "targets": [ ... ], "totals": { "targetAmount": 100000, "achievedAmount": 61000, "progressPercent": 61 } } ],
               "membersTotals": { } } ],
  "unassigned": [] }
```

`totals` add up **overall** targets only, so no sale is counted twice. Product targets appear in each person's `targets[]`.

### 2.7 Bulk assignment (admin; needs `sales-target:bulk_assign`)

1. `POST /api/sales-targets/bulk/preview` with `{ "rows": [ ... ] }`. Nothing is saved.
2. `POST /api/sales-targets/bulk/commit` with `{ "idempotencyKey": "<uuid made once on the phone>", "mode": "atomic" | "valid_only", "rows": [ ... ] }`.
3. `GET /api/sales-targets/bulk/:batchId` returns the stored result.

A row takes the same fields as a create body, plus a person picked by `employeeId`, `employeeCode` or `email`, plus an optional `rowRef` (for example the sheet cell) that is echoed back:

```json
{ "rowRef": "A2", "email": "employee@company.com", "name": "Jan target", "periodType": "monthly", "period": "2027-01", "targetAmount": 20000,
  "scope": "product", "productIds": "1,7", "productMode": "each" }
```

Each result row: `{ index, rowRef, status: "valid"|"error"|"created", targets: [{ assigneeId, periodType, startDate, endDate, productKey, targetId? }], error: { message, code, field, conflictingTargetId } }`.

| Mode | Behaviour |
|---|---|
| `atomic` | Any error returns 400 `BULK_ROWS_INVALID` with `data.rows`, and nothing is saved. |
| `valid_only` | Valid rows are created. Error rows are reported. Response 201 with `summary`. |

**Retries.** Sending the same `idempotencyKey` again returns the first result with `replayed: true`, and no new targets are made. Sending the same key with different rows returns 409 `IDEMPOTENCY_KEY_REUSED`. Generate the key once per upload attempt and reuse it when retrying after a network error.

At most 500 rows per request.

### 2.8 Sales eligibility

- `GET /api/sales-targets/eligibility` lists `people[{ id, name, role, isSalesEligible, source: "role_default"|"set" }]`.
- `PATCH /api/sales-targets/eligibility/:userId` with `{ "isSalesEligible": false }`. Admin only.

Only eligible people can get new personal targets or incentives (`NOT_SALES_ELIGIBLE`). By default, employees and managers are eligible.

---

## 3. Incentives & challenges

### 3.1 How payouts work (show this text in the app's help)

- Each person is measured on **their own cumulative** net sales in the window: pre-GST, after discounts, only the selected products if any were chosen. Units and orders are measured the same way.
- **Below the condition, the payout is ₹0. At or above it, the person earns the reward on the full amount.** Example rule: ₹1,00,000 minimum, 10%:

  | Event | Net sales | Earned |
  |---|---|---|
  | Order 1 | ₹60,000 | ₹0 |
  | Order 2 | ₹1,00,000 | ₹10,000 |
  | Order 3 | ₹1,20,000 | ₹12,000 |
  | Order 3 cancelled | ₹1,00,000 | ₹10,000 |
  | Order 2 cancelled | ₹60,000 | ₹0 |
  | Exactly ₹99,999.99 | ₹99,999.99 | ₹0 |

- Two people at ₹60,000 and ₹40,000 earn nothing: sales are not pooled.
- A product rule counts only that product's lines. A ₹1,20,000 order with Product A at ₹80,000 gives ₹80,000 toward an A-only challenge.
- `windowMode`:
  - `full_period`: the whole day or period counts, including orders before launch.
  - `from_launch`: only orders created after the rule is published count.
- A cancellation recalculates the original window and posts **only the difference** to the ledger.
- `stacking`:
  - `stack`: a person can earn several rules.
  - `exclusive`: when exclusive rules overlap, only the highest one pays that person.

### 3.2 My incentives (employee home card)

`GET /api/incentives/mine`

```json
{ "month": "2026-12", "monthToDate": 10000,
  "active": [ { "id": 31, "kind": "challenge", "name": "Friday ₹1L challenge", "summary": "Each person who reaches net sales of at least ₹1,00,000 on all products earns 10% of all qualifying net sales. ...",
                "window": { "start": "2026-12-22T04:30:00.000Z", "end": "2026-12-22T18:30:00.000Z", "final": true },
                "conditions": { "minNetAmount": 100000, "minUnits": null, "minOrders": null, "logic": "AND" },
                "reward": { "type": "percent", "percent": 10, "cap": null },
                "lifecycleStatus": "ACTIVE",
                "progress": { "netSales": 60000, "units": 1, "orders": 1, "qualified": false,
                              "remainingToQualify": { "netAmount": 40000, "units": null, "orders": null },
                              "progressPercent": 60, "earned": 0, "estimated": 0, "orderIds": [901] } } ],
  "upcoming": [], "recentlyClosed": [] }
```

- `earned`: the amount posted to the ledger. Use this for "You earned".
- `estimated`: what the current orders give. It can differ for a moment, or for `exclusive` rules.
- Show a countdown to `window.end`.

### 3.3 Rules

| Method & path | Who | Notes |
|---|---|---|
| `GET /api/incentives/rules?status=&kind=&from=&to=&page=&limit=` | all | Managers of incentives see every rule. Others see only published or cancelled rules that include them (or their team, with viewTeam). Each row has `me: { earned, netSales, qualified }` or `null`. |
| `GET /api/incentives/rules/:id` | all | Terms plus `progress[]`: own row only for an employee; the team for viewTeam; everyone for manage. Also `canManage`, `canEdit`. |
| `POST /api/incentives/rules/preview` | manage | Same body as create. Returns `summary`, `window`, `recipientCount`, `qualifiedNow`, `estimatedTotal` and `rows[]`. Nothing is saved. **Show the summary for confirmation before publishing.** |
| `POST /api/incentives/rules` | manage | Creates a draft. Add `"publish": true` to publish at once. Returns 201 and the rule. |
| `PATCH /api/incentives/rules/:id` | manage | **Drafts only.** A published rule returns 409 `RULE_FROZEN`. |
| `POST /api/incentives/rules/:id/publish` | manage | Freezes the terms (`version: 1`), fixes the window, notifies recipients and credits orders already in the window. A past period returns 400 `PERIOD_ENDED`. |
| `POST /api/incentives/rules/:id/cancel` | manage | Body `{ "reason": "..." }`. Anything already earned is reversed with a negative entry. |

Create body:

```json
{
  "kind": "challenge",                    // challenge (one day) | regular
  "name": "Friday ₹1L challenge",
  "date": "2026-12-26",                   // challenge; regular: periodType + period, or startDate + endDate
  "windowMode": "from_launch",            // full_period (default) | from_launch
  "productIds": [],                       // empty = all products
  "conditions": { "minNetAmount": 100000, "minUnits": null, "minOrders": null, "logic": "AND" },
  "reward": { "type": "percent", "percent": 10, "cap": 25000 },   // or { "type": "fixed", "amount": 2000 }
  "stacking": "stack",                    // stack | exclusive
  "employeeIds": [5, 9]                   // or "teamManagerId": 4, or "allEligible": true
}
```

Validation:
- At least one condition is required.
- `minUnits` needs products that share one unit.
- `percent` is greater than 0 and at most 100, with 2 decimals.
- Amounts are greater than 0 with 2 decimals.
- Recipients must be active, sales-eligible and inside the caller's scope.

### 3.4 Monthly statement

| Path | Who | Notes |
|---|---|---|
| `GET /api/incentives/statement?month=2026-12` | self | Add `&userId=` for a team member (needs viewTeam; otherwise 403 `TEAM_AMOUNTS_HIDDEN`). |
| `GET /api/incentives/statements?month=2026-12` | viewTeam | Everyone in scope: `earned`, `reversed`, `adjustments`, `net`. |
| `GET /api/incentives/months` | all | `{ currentMonth, finalized: [{ month, finalizedAt }] }` |
| `POST /api/incentives/months/2026-12/finalize` | admin + manage | Only for a month that has ended (otherwise 400 `MONTH_NOT_ENDED`). 409 `ALREADY_FINALIZED`. |

Example statement:

```json
{ "month": "2026-12", "status": "OPEN",                 // OPEN | PENDING_FINALIZATION | FINALIZED
  "user": { "id": 5, "name": "Neha" },
  "totals": { "earned": 22000, "reversed": -10000, "adjustments": 0, "net": 12000 },
  "byRule": [ { "ruleId": 31, "name": "Friday ₹1L challenge", "kind": "challenge", "earningDate": "2026-12-26", "net": 12000 } ],
  "entries": [ { "id": 77, "ruleId": 31, "ruleName": "...", "ruleVersion": 1, "kind": "earning", "earningDate": "2026-12-26", "postingMonth": "2026-12",
                 "previous": 0, "current": 10000, "amount": 10000, "qualifyingNetSales": 100000, "orderIds": [901, 902], "triggerOrderId": 902,
                 "reason": "order changed", "createdAt": "..." } ] }
```

**Month close.** A finalised month never changes. Suppose a December challenge order is cancelled in January after December was finalised. The correction appears in **January** as `kind: "adjustment"` with a negative `amount`, and December stays as it was. Show adjustments with their `earningDate` so the person sees which challenge they belong to.

---

## 4. Notifications (push and the notification list)

`type` is `sales_target`. Use `data.kind` to decide which screen to open:

| data.kind | When | Open |
|---|---|---|
| `incentive_launch` | a rule or challenge you are in is published | rule detail (`data.ruleId`) |
| `incentive_qualified` | you reached the condition (₹0 → amount) | rule detail |
| `incentive_increased` | the amount went up | rule detail |
| `incentive_corrected` | the amount went down (cancellation) | statement |
| `incentive_closed` | 00:05 IST the day after a rule ends: final result | rule detail |
| `TARGET_ENDED` | 00:05 IST the day after a target ends: achieved or missed | target detail (`data.targetId`) |
| existing: `assigned`, `updated`, `reminder`, `achieved`, `at_risk` | unchanged | target detail |

`data.screen` is `sales_incentive` for rule notifications and `sales_target` for target notifications. Each notification is sent at most once.

---

## 5. Suggested screens

**Employee**
1. Home card: `incentives/mine.active[0]` with a progress bar and the line "₹40,000 more to earn ₹10,000".
2. My Targets: Active, Upcoming and History tabs by `lifecycleStatus`; pace block; chart (§2.5).
3. Incentives: Active challenges, then "This month" statement, then past months.

**Manager**
- Team tree (§2.6) and team statements (§3.4).
- Create targets for the team, including product-wise targets.

**Admin / Owner**
- Everything above, plus the rule and challenge builder (preview, then publish), bulk upload (preview, then commit), eligibility switches and month close.

---

## 6. Error codes

| code | HTTP | Meaning |
|---|---|---|
| `DUPLICATE_TARGET` | 409 | same person, period type, overlapping dates and product basis; `conflictingTargetId` |
| `DUPLICATE_IN_REQUEST` | 409/row | two rows or periods of the same request overlap |
| `QUANTITY_NEEDS_PRODUCTS` / `INCOMPATIBLE_UNITS` | 400 | quantity or unit goals |
| `UNKNOWN_PRODUCT` | 400 | `productIds` that are not in the company's inventory |
| `UNKNOWN_PERSON` | row | bulk row person not found |
| `NOT_SALES_ELIGIBLE` | 400 | the person is not marked for sales; `userIds` |
| `ASSIGNEE_NOT_ALLOWED` | 403/400 | outside the caller's scope |
| `BULK_ROWS_INVALID` | 400 | atomic commit with bad rows; `rows` |
| `IDEMPOTENCY_KEY_REUSED` | 409 | the same key was used for a different upload |
| `RULE_FROZEN` | 409 | editing a published rule |
| `ALREADY_PUBLISHED` / `RULE_CANCELLED` | 409 | publish or cancel state |
| `PERIOD_ENDED` | 400 | publishing a rule whose dates have passed |
| `MONTH_NOT_ENDED` / `ALREADY_FINALIZED` | 400/409 | month close |
| `TEAM_AMOUNTS_HIDDEN` | 403 | someone else's incentive without viewTeam |
| `TARGET_ENDED` | 400 | editing a target whose period ended (cancel is still allowed) |
