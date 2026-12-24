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

## What changed (Dec 2026 — now matches the spec PDF)

1. **Weekly targets.** `periodType` can be `weekly`. Weeks run Monday to Sunday; the period key is the ISO week, e.g. `2026-W51` = 14–20 Dec 2026.
2. **Quarters follow the financial year from April.** `2026-Q1` = Apr–Jun 2026, `2026-Q2` = Jul–Sep, `2026-Q3` = Oct–Dec 2026, `2026-Q4` = **Jan–Mar 2027**. (Before, `2026-Q4` meant Oct–Dec.) Every target now has `periodKey` and a ready `periodLabel` such as `"Q3 FY 2026-27 (Oct–Dec 2026)"` or `"14–20 Dec 2026"`: show `periodLabel`, don't build your own.
3. **An order counts as soon as it is created** (draft, sent, imported or accepted). A cancelled, rejected or deleted order is taken off again.
4. **Locked periods never change.** If an order is cancelled after its target's period ended, the old target keeps it, and the amount comes off the person's **current** target of the same period type. Each target has `locked: true` once its period has ended.
5. **Cancelled orders are returned** by `GET /:id/orders` (`kind: "cancelled"`, `cancelled: true`) so the app can strike them through. See section 5.
6. **Filters and export for My Team:** `GET /api/sales-targets/options/filters` gives the branches, teams and period choices; pass `branchId` / `managerId` to `/dashboard` and `/team`; `GET /api/sales-targets/export` downloads the Excel file. See section 9.

## Who sees what in the app

| Role | Sales Target in the app | Sees | Can create / edit |
|---|---|---|---|
| **Employee** | Yes: **"My Sales Target"** | Only their own targets | **Never** (read-only) |
| **Manager** | Yes: "My Target" + "Team Targets" | Own + their team's targets | Only if the admin granted `sales-target:create/update` (`access.canCreate / canUpdate`) |
| Admin / Owner | Web (works on `/api` too) | Whole company | Yes |

- Employees also have **My Sales Target** on the web (same `/sales-targets/mine` data, same read-only rules).
- **How achievement is counted** (show `data.definition` in an info sheet): Achieved = sale orders **created** in the target period (India time) **minus orders cancelled**, credited to the order's owner. An order created from a lead counts for the lead owner. The amount is **after discount, before GST**. A cancellation after the period ended leaves that closed period alone and comes off the current target. Leads never count. The app **never calculates achievement itself**; it always shows the API's numbers.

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
  "periodTypes": ["weekly", "monthly", "quarterly", "yearly", "custom"],
  "statuses": [
    { "value": "not_started", "label": "Not Started" },
    { "value": "in_progress", "label": "In Progress" },
    { "value": "on_track",    "label": "On Track" },
    { "value": "at_risk",     "label": "At Risk" },
    { "value": "achieved",    "label": "Achieved" },
    { "value": "overdue",     "label": "Overdue" },
    { "value": "cancelled",   "label": "Cancelled" }
  ],
  "definition": "Achieved = sale orders created in the target period (IST order date) minus orders cancelled, …"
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

**Manager:** `/sales-targets/mine` also returns the team targets the manager leads (`assignmentType: "team"`, `team.label`). Show them with a "Team" tag: they count the whole team's orders. `performance` and `recentOrders` stay the manager's own sales.

## 4. The Target object (used everywhere)

```bash
curl $BASE/api/sales-targets/94 -H "Authorization: Bearer $TOKEN"
```

```json
{
  "id": 94,
  "name": "December Sales Target",
  "periodType": "monthly",                 // weekly | monthly | quarterly | yearly | custom
  "periodKey": "2026-12",                  // 2026-W51 · 2026-12 · 2026-Q3 (financial year) · 2026 · null for custom
  "periodLabel": "Dec 2026",               // show this: "14–20 Dec 2026", "Q3 FY 2026-27 (Oct–Dec 2026)", "2026"
  "locked": false,                         // true once the period has ended (the target never changes again)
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

  "achievedAmount": 86400,                 // orders created minus cancelled (before GST)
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

## 5. Orders and cancellations of a target

```bash
curl "$BASE/api/sales-targets/94/orders?page=1&limit=20" -H "Authorization: Bearer $TOKEN"
```

Newest event first. Each item has a `kind`:

| kind | What it is | `countedAmount` | Show |
|---|---|---|---|
| `counted` | Created in this period; counts | `+amount` | normal row |
| `cancelled` | Created in this period, then cancelled (or rejected / deleted) before it ended | `0` | **struck through** |
| `deducted` | An older order cancelled during this period, after its own period had ended | `-amount` | red, "− ₹amount" |

A `counted` row with `cancelled: true` was cancelled **after this period ended**: it still counts here because the period is locked (its amount came off the current target instead). Show it normally, with `note`.

```json
{
  "items": [
    { "id": 92, "number": "0000000088", "customerName": "LeadTest mxocrexz-2", "status": "accepted",
      "orderDate": "2026-12-15", "amount": 80000,
      "kind": "counted", "counted": true, "cancelled": false, "cancelledOn": null, "countedAmount": 80000, "note": null,
      "leadId": 55,                                   // set when the order came from a lead → badge "From lead"
      "owner": { "id": 5, "name": "Neha Singh", "email": "employee@salesverademo.com" } },
    { "id": 95, "number": "0000000091", "customerName": "Sharma Traders", "status": "cancelled",
      "orderDate": "2026-12-15", "amount": 10000,
      "kind": "cancelled", "counted": false, "cancelled": true, "cancelledOn": "2026-12-15", "countedAmount": 0,
      "note": "Cancelled — not counted", "leadId": null, "owner": { "id": 5, "name": "Neha Singh", "email": "…" } },
    { "id": 71, "number": "0000000070", "customerName": "Gupta & Sons", "status": "cancelled",
      "orderDate": "2026-11-26", "amount": 30000,
      "kind": "deducted", "counted": false, "cancelled": true, "cancelledOn": "2026-12-15", "countedAmount": -30000,
      "note": "Cancelled after its own period ended — taken off this target", "leadId": null, "owner": { "id": 5, "name": "Neha Singh", "email": "…" } }
  ],
  "summary": { "counted": 12, "countedAmount": 640100, "cancelled": 10, "cancelledAmount": 23050, "deducted": 1, "deductedAmount": 30000 },
  "pagination": { "page": 1, "limit": 20, "total": 23, "totalPages": 2 }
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
| `period` | `2026-W51` (week, Mon–Sun) · `2026-12` (month) · `2026-Q3` (financial-year quarter: Q1 = Apr–Jun) · `2026` (year) |
| `from`, `to` | custom range `YYYY-MM-DD` (instead of `period`) |
| `periodType` | `weekly` · `monthly` · `quarterly` · `yearly` · `custom` |
| `status` | comma list of progress statuses |
| `employeeId` | one person (manager) |
| `assignmentType` | `employee` · `team` |
| `search` | target name, employee name, email or employee ID |
| `page`, `limit` | paging (limit ≤ 200, default 20) |

Response: `{ "items": [Target…], "pagination": { "page": 1, "limit": 20, "total": 154, "totalPages": 8, "hasPrev": false, "hasNext": true }, "definition": "…" }`. Newest period first. For infinite scroll, load `page + 1` while `hasNext` is true. A page past the end returns `items: []`.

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

### Leaderboard, one page at a time

The dashboard response still has the full `leaderboard`. For a long list, page it from the server instead (same filters as `/dashboard`):

```bash
curl "$BASE/api/sales-targets/leaderboard?period=2026-12&page=1&limit=10&search=neha" -H "Authorization: Bearer $TOKEN"
# → { "items": [ { "rank", "targetId", "employee", "ordersClosed", "revenue", "targetAmount", "targetOrderCount", "progressPercent", "status", "statusLabel" } ],
#     "pagination": { "page", "limit", "total", "totalPages", "hasPrev", "hasNext" }, "totalPeople": 12 }
```

Ranks are worked out over everyone before the search and the page, so a searched person keeps their real rank. `limit` ≤ 100, default 10. `totalPeople` is the count before the search.

## 9. Team performance (manager): filters and export

The My Team screen's filters come from one call (admin: whole company; manager: own team; employee: 403):

```bash
curl "$BASE/api/sales-targets/options/filters" -H "Authorization: Bearer $TOKEN"
```

```json
{
  "periodTypes": [ { "value": "weekly", "label": "Weekly" }, { "value": "monthly", "label": "Monthly" }, … ],
  "periods": [
    { "periodType": "weekly", "period": "2026-W51", "name": "This week", "label": "14–20 Dec 2026", "from": "2026-12-14", "to": "2026-12-20" },
    { "periodType": "monthly", "period": "2026-12", "name": "This month", "label": "Dec 2026", … },
    { "periodType": "quarterly", "period": "2026-Q3", "name": "This quarter", "label": "Q3 FY 2026-27 (Oct–Dec 2026)", … },
    …
  ],
  "branches": [ { "id": 1, "name": "Head Office" }, { "id": 2, "name": "Chandigarh Branch" } ],
  "teams": [ { "managerId": 4, "label": "Amit Verma's team", "members": 41 } ]
}
```

Pass the choices to `/team` or `/dashboard`: `?period=2026-W51&branchId=2&managerId=4`. Export the same view to Excel:

```bash
curl -o targets.xlsx "$BASE/api/sales-targets/export?period=2026-W51&branchId=2" -H "Authorization: Bearer $TOKEN"
# 200, Content-Type application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; needs sales-target:export (managers have it by default)
```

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
  "name": "December Sales Target",
  "periodType": "monthly", "period": "2026-12",          # weekly → "2026-W51", quarterly → "2026-Q3" (FY), yearly → "2026", custom → startDate + endDate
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

## 11a. Team split (team targets)

A team target may be split between the team's members (`distribution` on the Target: `equal`, `manager` or `null`).

- **Member's share:** an ordinary target in `/sales-targets/mine` with `parentTarget: { id, name }`. Show "Your share of the team target <name>". `permissions.canEdit` is false.
- **Team target (manager):** `GET /sales-targets/:id` returns `split`: `distribution`, `canSplit`, `balanced`, `allocatedAmount` / `remainingAmount`, `allocatedOrders` / `remainingOrders`, `members[]` (`user`, `inTeam`, `share` with progress or `null`).
- **"Manager decides":** when `split.canSplit` is true, show a Split button. Send `PUT /sales-targets/:id/split` with `{ "allocations": [{ "employeeId": 5, "targetAmount": 50000, "targetOrderCount": 4 }] }`. The shares may add up to the whole team target (full split) or to less (partial split — the rest stays with the team, unassigned), but never more (400 `SPLIT_OVER_TARGET`); 0 = no share. `split.splitState` is `none` / `partial` / `full` (`balanced` = full).
- **Give part to employees (manager, own target):** when `permissions.canHandOff` is true on `GET /sales-targets/:id`, show a "Give part to employees" button. `GET /sales-targets/:id/hand-off` returns `canHandOff`, `reason`, `targetAmount`, `targetOrderCount`, `maxAmount` / `maxOrders` (the most that can be given — the manager keeps the rest) and `members[]` (`user`, `existingTarget` = a target of the same period type the member already has, or `null`; such members can't take a part). Send `POST /sales-targets/:id/hand-off` with `{ "allocations": [{ "employeeId": 5, "targetAmount": 30000, "targetOrderCount": 3 }], "note": "optional" }`. Each member gets their own target for the same period (their own orders count on it); the manager's target goes down by the same total. Errors: 400 `HANDOFF_TOO_MUCH` (must give less than the whole target), 400/403 `HANDOFF_NOT_ALLOWED` (not your own personal target, team target, ended, cancelled, product-wise), 403 `ASSIGNEE_NOT_ALLOWED` (not in your team), 409 `DUPLICATE_TARGET` (member already has a target for this period). History action `HANDED_OFF`; whoever set the target is notified, each member gets "New Sales Target".

The manager gets a "New sales target for your team" notification ending "Decide how much each team member does."; members get one for their share.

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
Socket event `sales_target_updated` `{ targetId }` means the achievement changed (an order was created or cancelled). Refresh the open target or home screen.

---

## Error codes

| HTTP | `data.code` | Meaning / what the app should do |
|---|---|---|
| 401 | – | Token missing, expired or invalid: refresh the token or log in again |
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
   - Tab "Orders": GET /:id/orders, paginated (infinite scroll, limit 20), row = number,
     date, customer, amount, "From lead" badge when leadId, owner name (team targets).
     kind "cancelled" → strike the row through (not counted); kind "deducted" → red "− ₹amount"
     with the note; show item.note under the row when present.
   - Tab "History": GET /:id/history timeline (CREATED, UPDATED, PERIOD_CHANGED, REASSIGNED,
     CANCELLED) with actor + IST date-time; for changes show "field: old → new".
   - Buttons only from data.permissions: Edit (canEdit), Cancel target (canCancel, confirm dialog).
3. Team Targets (manager):
   - Dashboard tab (GET /api/sales-targets/dashboard?period=…): period selector, branch and team
     filters, all from GET /api/sales-targets/options/filters (show each period's "name · label");
     an Export button (GET /api/sales-targets/export with the same filters, save/share the .xlsx); KPI cards (Target, Achieved with salesChange arrow,
     Remaining, Orders x/y, Days left), half-gauge with gauge.percent and change vs last period,
     status counts, leaderboard (rank, avatar, name, orders, sales, progress bar, chip) with search,
     sales bar chart from series (Daily / Weekly / Monthly) with a dashed target-pace line, team
     targets, "Needs attention" (atRisk) list, recent activity.
   - List tab (GET /api/sales-targets): filters for period, status (multi), search; infinite scroll.
   - Tap a person → Employee Targets (GET /api/sales-targets/employees/:userId), same layout as
     screen 1 for that person.
4. New / Edit target (manager, only with permission):
   - Name; period type (Weekly / Monthly / Quarterly / Yearly / Custom); period picker (week
     Mon–Sun "2026-W51", month, financial-year quarter "2026-Q3" = Oct–Dec, or year) or start + end dates for Custom (end ≥ start); target amount (₹, before GST); target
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
