# Sales Target — Mobile API Guide (Flutter)

All mobile calls use the **`/api`** prefix and a Bearer token from the mobile login.
Every JSON response has the same envelope:

```json
{ "success": true, "code": 200, "message": "…", "data": { … } }
```

On error: `success: false`, `code` = HTTP status, `message` = text you can show to the user, and for business errors `data.code` = a machine code (see [Error codes](#error-codes)).

```bash
BASE=http://localhost:4800      # use your server URL in the app
```

The examples below are real responses from the demo company (trimmed where marked `…`).

---

## Who sees what in the app

| Role | Sales Target in the app | Sees | Can create / edit |
|---|---|---|---|
| **Employee** | Yes: **"My Sales Target"** | Only their own targets | **Never** (read-only) |
| **Manager** | Yes: "My Target" + "Team Targets" | Own + their team's targets | Only if the admin granted `sales-target:create/update` (`access.canCreate / canUpdate`) |
| Admin / Owner | Web (works on `/api` too) | Whole company | Yes |

- The employee experience is **mobile only**: the web refuses employees with 403 `SALES_TARGET_MOBILE_ONLY`.
- **How achievement is counted** (show `data.definition` in an info sheet): only **accepted** sale orders dated inside the target period (India time), credited to the order's owner. An order created from a lead counts for the lead owner. The amount is **after discount, before GST**. Drafts, sent, rejected and cancelled orders, leads and quotations never count. The app **never calculates achievement itself**; it always shows the API's numbers.

---

## 1. Login (existing)

```bash
curl -X POST $BASE/api/login -H "Content-Type: application/json" \
  -d '{"email":"employee@salesverademo.com","password":"<password>"}'
```

**Response** `data`: `{ accessToken, refreshToken, user }`. Send `Authorization: Bearer <accessToken>` on every call below.
Keep sending `deviceToken` (FCM) as the app already does, because target notifications are pushed to it.

---

## 2. Should the app show the Sales Target menu?

```bash
curl $BASE/api/sales-targets/access -H "Authorization: Bearer $TOKEN"
```

Call this **when the app opens** (and on resume). It never returns 403.

```json
{
  "enabled": true,                 // show the menu?
  "role": "employee",              // employee | manager | admin | user
  "scope": "self",                 // self (employee) | team (manager) | company (admin)
  "canCreate": false,              // show "New target" (managers only if granted)
  "canUpdate": false,              // show Edit / Cancel
  "canExport": false,
  "periodTypes": ["monthly", "quarterly", "yearly", "custom"],
  "statuses": [
    { "value": "not_started", "label": "Not Started" },
    { "value": "in_progress", "label": "In Progress" },
    { "value": "on_track",    "label": "On Track" },
    { "value": "at_risk",     "label": "At Risk" },
    { "value": "achieved",    "label": "Achieved" },
    { "value": "overdue",     "label": "Overdue" },
    { "value": "cancelled",   "label": "Cancelled" }
  ],
  "definition": "Achieved sales = accepted sale orders dated inside the target period (IST), …"
}
```

---

## 3. My Sales Target (employee home; a manager's own target too)

```bash
curl "$BASE/api/sales-targets/mine?group=week" -H "Authorization: Bearer $TOKEN"
```

| Query | Values | Default |
|---|---|---|
| `group` | `day` (this month) · `week` (last ~2 months) · `month` (last 6 months) | `month` |

```json
{
  "current": { …Target object (section 4)… },   // the running target, or null → show "No active target"
  "currentTargets": [ … ],                      // all running targets (e.g. a monthly AND a quarterly one)
  "upcoming": [ … ],                            // future targets, soonest first
  "history": [ … ],                             // ended targets, newest first (Achieved / Overdue)
  "performance": {
    "group": "week", "from": "2026-10-01", "to": "2026-12-15",
    "series": [
      { "bucket": "2026-11-23", "orders": 1, "amount": 45150 },
      { "bucket": "2026-12-14", "orders": 3, "amount": 86400 }
    ]                                            // only buckets with sales are returned: fill gaps with 0
  },
  "recentOrders": [
    { "id": 92, "number": "0000000088", "customerName": "LeadTest mxocrexz-2", "orderDate": "2026-12-15", "amount": 68500 }
  ],
  "definition": "…"
}
```

`bucket` is the first day of the day, week (Monday) or month.

---

## 4. The Target object (used everywhere)

```bash
curl $BASE/api/sales-targets/94 -H "Authorization: Bearer $TOKEN"
```

```json
{
  "id": 94,
  "name": "December sales target",
  "periodType": "monthly",                 // monthly | quarterly | yearly | custom
  "startDate": "2026-12-01", "endDate": "2026-12-31",
  "targetType": "both",                    // amount | orders | both
  "assignmentType": "employee",            // employee | team
  "employee": { "id": 5, "name": "Neha Singh", "employeeCode": "EMP00005", "branch": "Head Office", "department": null, … },
  "team": null,                            // for team targets: { "manager": {…}, "label": "Amit Verma's team" }
  "assigneeName": "Neha Singh",
  "targetAmount": 75000,                   // null = amount not measured
  "targetOrderCount": 3,                   // null = orders not measured
  "description": "…",
  "createdBy": { "id": 3, "name": "Priya Sharma", … },
  "updatedBy": null,
  "createdAt": "2026-12-15T07:29:17.435Z", "updatedAt": "…",

  "achievedAmount": 86400,                 // from accepted orders (before GST)
  "remainingAmount": 0,                    // never below 0; null if not measured
  "amountPercent": 115.2,                  // NOT capped: over-achievement shows > 100
  "achievedOrders": 3,
  "remainingOrders": 0,
  "orderPercent": 100,
  "progressPercent": 100,                  // the lower of the measured percents → use for the main bar
  "expectedPercent": 48.39,                // where they "should" be today (days elapsed ÷ days total)
  "daysTotal": 31, "daysElapsed": 15, "daysRemaining": 17,

  "status": "active",                      // record status: active | cancelled
  "progressStatus": "achieved",            // use THIS for the status chip
  "statusLabel": "Achieved",
  "permissions": { "canEdit": false, "canCancel": false, "canViewHistory": true, "editBlockedReason": null },
  "definition": "…"
}
```

**Status chip colours** (always show the label too, never the colour alone):
`achieved` green · `on_track` blue · `in_progress` light blue · `at_risk` orange · `overdue` red · `not_started` / `cancelled` grey.

**Progress bar:** fill with `min(progressPercent, 100)` and write `progressPercent` as text (it may be 115%). Show a small marker at `expectedPercent`.

---

## 5. Orders that counted for a target

```bash
curl "$BASE/api/sales-targets/94/orders?page=1&limit=20" -H "Authorization: Bearer $TOKEN"
```

```json
{
  "items": [
    { "id": 92, "number": "0000000088", "customerName": "LeadTest mxocrexz-2", "status": "accepted",
      "orderDate": "2026-12-15", "amount": 68500,
      "leadId": 55,                                   // set when the order came from a lead → badge "From lead"
      "owner": { "id": 5, "name": "Neha Singh", "email": "employee@salesverademo.com" } }
  ],
  "pagination": { "page": 1, "limit": 20, "total": 3, "totalPages": 1 }
}
```

Tapping an order can open the app's existing sales-order details for `id`.

---

## 6. Target history (audit)

```bash
curl $BASE/api/sales-targets/94/history -H "Authorization: Bearer $TOKEN"
```

```json
[
  { "id": 202, "action": "CREATED",                 // CREATED | UPDATED | PERIOD_CHANGED | REASSIGNED | CANCELLED
    "previousValue": null,
    "newValue": { "targetAmount": 75000, "targetOrderCount": 3, "startDate": "2026-12-01", "endDate": "2026-12-31", … },
    "changedAt": "2026-12-15T07:29:17.435Z",
    "changedBy": { "id": 3, "name": "Priya Sharma", "role": "admin" } }
]
```

For UPDATED, PERIOD_CHANGED and REASSIGNED, show each changed field as `old → new`.

---

## 7. Target list (manager: team · employee: own)

```bash
curl "$BASE/api/sales-targets?period=2026-12&status=at_risk,overdue&page=1&limit=20" -H "Authorization: Bearer $TOKEN"
```

| Query | Meaning |
|---|---|
| `period` | `2026-12` (month) · `2026-Q4` (quarter) · `2026` (year) |
| `from`, `to` | custom range `YYYY-MM-DD` (instead of `period`) |
| `periodType` | `monthly` · `quarterly` · `yearly` · `custom` |
| `status` | comma list of progress statuses |
| `employeeId` | one person (manager) |
| `assignmentType` | `employee` · `team` |
| `search` | target name, employee name, email or employee ID |
| `page`, `limit` | paging (limit ≤ 200, default 20) |

Response: `{ "items": [Target…], "pagination": {…}, "definition": "…" }`.

---

## 8. Dashboard (manager: team · employee: self)

```bash
curl "$BASE/api/sales-targets/dashboard?period=2026-12&group=day" -H "Authorization: Bearer $TOKEN"
```

Query: `period` (default: this month), `group` (`day`, `week` or `month`), and `employeeId` for a manager.
The totals add up **employee targets of one period type** (a month → monthly targets), so a sale is never counted twice.

```json
{
  "window": { "from": "2026-12-01", "to": "2026-12-31", "periodType": "monthly", "group": "day",
              "previous": { "from": "2026-11-01", "to": "2026-11-30" }, "today": "2026-12-15", "daysLeft": 17 },
  "totals": { "targets": 10, "employees": 10,
              "targetAmount": 473000, "achievedAmount": 244650, "remainingAmount": 243450, "achievementPercent": 51.72,
              "targetOrders": 22, "completedOrders": 10, "remainingOrders": 12, "orderPercent": 45.45,
              "achievedCount": 2, "onTrackCount": 2, "inProgressCount": 1, "atRiskCount": 5, "overdueCount": 0, "notStartedCount": 0 },
  "gauge": { "percent": 51.72, "previousPercent": 112.87, "change": -61.15 },
  "salesChange": 441.86,                  // % vs previous period (null when previous was 0)
  "leaderboard": [
    { "rank": 1, "targetId": 94, "employee": { "id": 5, "name": "Neha Singh", "employeeCode": "EMP00005", … },
      "ordersClosed": 3, "revenue": 86400, "targetAmount": 75000, "targetOrderCount": 3,
      "amountPercent": 115.2, "orderPercent": 100, "progressPercent": 100, "status": "achieved", "statusLabel": "Achieved" }
  ],
  "atRisk": [ { "targetId": 103, "employee": {…}, "progressPercent": 0, "expectedPercent": 48.39, "status": "at_risk", "statusLabel": "At Risk" } ],
  "teamTargets": [ …Target objects with assignmentType "team"… ],
  "series": [ { "bucket": "2026-12-01", "sales": 0, "orders": 0, "target": 15258.06 } ],   // bar chart; target = target pace for the bucket
  "seriesPeak": 244650,
  "attainment": [ { "day": 15, "date": "2026-12-15", "current": 244650, "previous": 0 } ],  // running total; current is null after today
  "topOrders": [ … ],
  "recentActivity": [ { "at": "2026-12-15T12:00:00.000Z", "kind": "order", "text": "Aadhya Reddy closed 0000000090 for …", "amount": 15000 } ],
  "teams": [ … ],                        // employee targets grouped by reporting manager (employee: [])
  "definition": "…"
}
```

---

## 9. Team performance (manager)

```bash
curl "$BASE/api/sales-targets/team?period=2026-12" -H "Authorization: Bearer $TOKEN"
```

Same shape as the dashboard plus `manager` and `completed` (the leaderboard rows that are achieved). A manager may pass `managerId` only for a sub-manager inside their own team.

## 10. One employee's targets (manager)

```bash
curl "$BASE/api/sales-targets/employees/5?group=month" -H "Authorization: Bearer $TOKEN"
```

```json
{ "employee": { "id": 5, "name": "Neha Singh", "employeeCode": "EMP00005", "branch": "Head Office", "status": "active",
                "manager": { "id": 4, "name": "Amit Verma" } },
  "current": {…}, "currentTargets": [ … ], "upcoming": [ … ], "history": [ … ], "performance": {…}, "recentOrders": [ … ] }
```

The same parts as section 3, for someone in the manager's team. Anyone outside the team returns 404.

---

## 11. Create / edit / cancel (manager with permission only)

Only show these when `access.canCreate` / `canUpdate` is true. An employee gets **403** on all of them.

```bash
# People and teams the manager may assign to (their team; never themself)
curl $BASE/api/sales-targets/options/assignees -H "Authorization: Bearer $TOKEN"
# → { "employees": [ { "id", "name", "employeeCode", "department", "email", "role" } ], "teams": [ { "managerId", "label", "members" } ] }

# Create: one target per selected employee (all or nothing)
curl -X POST $BASE/api/sales-targets -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{
  "name": "December sales target",
  "periodType": "monthly", "period": "2026-12",          # quarterly → "2026-Q4", yearly → "2026", custom → startDate + endDate
  "targetAmount": 75000, "targetOrderCount": 3,          # at least one > 0; leave one out to not measure it
  "assignmentType": "employee", "employeeIds": [5, 53],  # or "assignmentType": "team", "teamManagerId": 4
  "description": "optional"
}'
# 201 → { "created": 2, "batchId": "…", "targets": [Target…] }

# Edit (only while the period hasn't ended, and only targets this manager created)
curl -X PATCH $BASE/api/sales-targets/94 -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "targetAmount": 90000 }'            # also: name, period / startDate / endDate, targetOrderCount, description, employeeId (reassign)

# Cancel
curl -X PATCH $BASE/api/sales-targets/94 -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "status": "cancelled" }'
```

Validation errors are 400, with `message` and `data.field` (`name`, `targetAmount`, `targetOrderCount`, `startDate`, `endDate`, `period`, `employeeIds`, `teamManagerId`). Highlight that field.

---

## 12. Notifications

Sales Target notifications use the existing list (`GET /api/notifications`), socket and Firebase push, with `type: "sales_target"`:

```json
{ "type": "sales_target", "title": "Target achieved 🎉",
  "body": "You reached your target \"November sales target\" (₹40,000 (2026-11-01 to 2026-11-30)).",
  "data": { "kind": "achieved", "screen": "sales_target", "targetId": 109 } }
```

| `data.kind` | Who gets it |
|---|---|
| `assigned` | Employee (or the manager for a team target) when a target is set or reassigned to them |
| `updated` | Same people, when the target changes |
| `reminder` | Daily at 10:00 IST when the period ends within 3 days and isn't met |
| `achieved` | The employee, the first time the target is met |
| `team_achieved` | Their manager |
| `creator_achieved` | Whoever set the target |
| `at_risk` | Manager, weekly (only if enabled on the server) |

Tapping one opens **Target Details** for `data.targetId`. In push payloads every value is a string, so convert it to an int.
Socket event `sales_target_updated` `{ targetId }` means the achievement changed (an order was accepted or cancelled). Refresh the open target or home screen.

---

## Error codes

| HTTP | `data.code` | Meaning / what the app should do |
|---|---|---|
| 401 | – | Token missing, expired or invalid: refresh the token or log in again |
| 403 | `SALES_TARGET_MOBILE_ONLY` | Employee using a web token |
| 403 | `SALES_TARGET_ROLE` | Role without Sales Target |
| 403 | – | No permission for this action (e.g. employee creating, manager without `create`): hide the button, show `message` |
| 403 | `ASSIGNEE_NOT_ALLOWED` | Manager chose someone outside their team (or themself) |
| 400 | `TARGET_ENDED` | Period is over: edit not allowed (cancel still is) |
| 400 | – | Validation: show `message`, highlight `data.field` |
| 404 | – | Target or employee doesn't exist or isn't visible to this user: "This target is no longer available" and go back |
| 409 | `DUPLICATE_TARGET` | That person or team already has an active target of this period type in those dates (`data.conflictingTargetId`): offer "Open existing target" |

---

## Prompt for building the mobile screens

Copy the prompt below into the AI assistant or task description for the Flutter developer.

```text
Add a "Sales Target" module to our existing SalesVera Flutter app. The backend is done; use only
the APIs in docs/sales-target-mobile-api.md (all under /api, Bearer token from the existing login).
Follow the app's existing architecture, state management, API client, models, theme, widgets and
navigation. Do not change any existing feature.

WHO SEES IT
- On app start and resume call GET /api/sales-targets/access. Show the menu only if data.enabled.
- Employee: "My Sales Target" only, fully read-only (never show create/edit/cancel).
- Manager: "My Target" + "Team Targets" (+ "New target" / Edit / Cancel only when
  access.canCreate / canUpdate are true).
- Never calculate achievement in the app. Show the API values. Put data.definition in an "How is
  this calculated?" info sheet.

MODELS
- SalesTarget (section 4 of the doc), with nullable targetAmount / targetOrderCount / remaining* /
  *Percent. A null metric means "not measured": hide that row instead of showing 0.
- Use progressStatus + statusLabel for the chip. Colours: achieved green, on_track blue,
  in_progress light blue, at_risk orange, overdue red, not_started/cancelled grey, always with label.

SCREENS
1. My Sales Target (GET /api/sales-targets/mine):
   - Hero card for "current": name, period (01 Dec – 31 Dec 2026), big circular or half-gauge with
     progressPercent (text can exceed 100%), "₹86,400 of ₹75,000", orders "3 of 3", remaining
     amount and orders, "17 days left", status chip, and a marker or line "Expected today: 48%".
     If currentTargets has more than one (monthly + quarterly), use a horizontal pager.
   - "No active target" empty state when current is null (show the next upcoming one if any).
   - Performance chart: bar chart of performance.series with Daily / Weekly / Monthly toggle
     (group=day|week|month). Fill missing buckets with 0. Tooltip: amount + orders.
   - Recent counted orders list (recentOrders), then Upcoming and Past targets (history) as cards
     with chip and progress bar. Tap → Target Details.
   - Pull-to-refresh. Refresh when the socket event "sales_target_updated" arrives.
2. Target Details (GET /api/sales-targets/:id):
   - Header, assignee (or team label), dates, status chip, progress bar with expected marker,
     metric grid: Target amount, Achieved (amountPercent), Remaining, Target orders, Completed
     (orderPercent), Remaining orders, days left; description; "Set by X on date".
   - Tab "Counted orders": GET /:id/orders, paginated (infinite scroll, limit 20), row = number,
     date, customer, amount, "From lead" badge when leadId, owner name (team targets).
   - Tab "History": GET /:id/history timeline (CREATED, UPDATED, PERIOD_CHANGED, REASSIGNED,
     CANCELLED) with actor + IST date-time; for changes show "field: old → new".
   - Buttons only from data.permissions: Edit (canEdit), Cancel target (canCancel, confirm dialog).
3. Team Targets (manager):
   - Dashboard tab (GET /api/sales-targets/dashboard?period=…): period selector (This month,
     Last month, This quarter, This year), KPI cards (Target, Achieved with salesChange arrow,
     Remaining, Orders x/y, Days left), half-gauge with gauge.percent and change vs last period,
     status counts, leaderboard (rank, avatar, name, orders, sales, progress bar, chip) with search,
     sales bar chart from series (Daily / Weekly / Monthly) with a dashed target-pace line, team
     targets, "Needs attention" (atRisk) list, recent activity.
   - List tab (GET /api/sales-targets): filters for period, status (multi), search; infinite scroll.
   - Tap a person → Employee Targets (GET /api/sales-targets/employees/:userId), same layout as
     screen 1 for that person.
4. New / Edit target (manager, only with permission):
   - Name; period type (Monthly / Quarterly / Yearly / Custom); period picker (month, quarter or
     year) or start + end dates for Custom (end ≥ start); target amount (₹, before GST); target
     orders (whole number); at least one of the two > 0.
   - Assign to: Employees (multi-select with search, from /options/assignees) or Team (single).
   - POST /api/sales-targets (multi-select creates one target each) or PATCH /:id (only changed
     fields). Disable Save while saving. Show server messages; highlight data.field on 400;
     on 409 DUPLICATE_TARGET offer "Open existing target" (data.conflictingTargetId).

NOTIFICATIONS
- type "sales_target" (data.kind assigned / updated / reminder / achieved / team_achieved /
  creator_achieved / at_risk): trophy icon for achieved, target icon otherwise. Tap opens Target
  Details for data.targetId (string → int) from the list and from a Firebase push (foreground,
  background and terminated).

GENERAL
- Amounts in ₹ with Indian grouping (₹1,20,000); short form in charts (₹1.2L, ₹45K).
- Dates from the API are YYYY-MM-DD; show "15 Dec 2026". Date-times in IST.
- Errors: show "message"; 404 → "This target is no longer available" and go back.
- No hard-coded or dummy data in the app.
- Test with the demo employee (employee@salesverademo.com) and manager (manager@salesverademo.com):
  employee sees only own targets and no edit buttons; achieved / on track / at risk chips;
  over-achievement > 100%; a target with orders only; manager dashboard and leaderboard; tapping
  an "achieved" push opens the target.
```
