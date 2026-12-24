# Sales Target Management

Backend: `src/modules/salesTarget/` · migrations `0066`–`0068`, `0073` (weekly) · web: `src/pages/salesTargets/` (frontend repo).

## Roles

| Role | Web | Mobile app | Scope | Can write |
|---|---|---|---|---|
| Owner (`user`) / Admin | yes | yes | whole company | create, edit, cancel, export |
| Manager | yes | yes | self + reporting tree | view, export by default; create/edit **only if granted** `sales-target:create/update`, only for their own team, never themselves, and only targets they created |
| Employee | yes: **My Sales Target** (read-only) | yes | own targets only | nothing |

Permissions (`sales-target`): `view`, `create`, `update`, `export`. Every route checks the JWT, role and company, then the permission. Every row is checked against the caller's scope again, so a changed id returns 404.

## How achievement is calculated

* **Periods** (spec): weekly (ISO weeks, Monday–Sunday, key `2026-W51`), monthly (`2026-12`), quarterly on the **financial year from April** (`2026-Q1` = Apr–Jun 2026 … `2026-Q4` = Jan–Mar 2027), yearly (`2026`) and custom dates. Each target carries `periodKey`, `periodLabel` and `locked` (period ended).
* **Counted orders**: sale orders (`quotations`) of the same company **as soon as they are created** (status draft, imported, sent or accepted), whose IST order date (`createdAt`) is inside the target period, owned (`quotations.userId`) by the employee, or for a team target by the manager or anyone below them. An order created from a lead belongs to the lead's owner.
* **Cancellations**: a cancelled, rejected or deleted order is taken off again. The cancellation day is `quotation.cancelledAt` (written by the cancel feature), else the row's `updatedAt`.
* **Locked periods never change**: an order cancelled **after** its target's period ended still counts in that closed target; its amount is taken off the person's (or team's) **current** target of the same period type — the target whose period holds the cancellation day — provided the order had counted in an earlier target of theirs. `GET /:id/orders` lists these as `kind: "deducted"`.
* **Never counted**: leads, proforma invoices, and orders cancelled within their own period (listed as `kind: "cancelled"`, struck through).
* **Amount**: `totalValue`, which is after line discounts and **before GST**. A Tally re-import of the same document (same `guid`) counts once.
* **Percent**: achieved ÷ target × 100. It is not capped, so over-achievement shows (e.g. 130%).
* **Remaining**: `max(target − achieved, 0)`.
* **Progress status**:
  * `cancelled`.
  * `achieved`: every measured metric is ≥ 100%.
  * `not_started`: before the start date.
  * `overdue`: the period ended short of the target.
  * `on_track`: progress is at or above the expected % (elapsed days ÷ total days).
  * `in_progress`: the first 10% of the period, or progress ≥ 80% of expected.
  * `at_risk`: otherwise.

  The two thresholds are set by the env vars `SALES_TARGET_EARLY_GRACE` and `SALES_TARGET_AT_RISK_RATIO`.
* **Duplicates**: one person or team can't hold two *active* targets of the same period type whose dates overlap (409 `DUPLICATE_TARGET`). Dashboard totals add up **employee** targets of one period type, and team targets are shown beside them, so no sale is counted twice.
* **Contribution ledger** (`sales_target_orders`): the record of which orders counted, kept in step by order hooks, a 30-minute sweep and `POST /:id/recalculate`. It is idempotent, with UNIQUE(target, order). Totals are always read live from the sale orders.

## Notifications (`type: "sales_target"`)

`data.kind` is one of:

* `assigned`, `updated`: sent to the employee, or to the manager for a team target.
* `reminder`: daily at 10:00 IST when the period ends within `SALES_TARGET_REMINDER_DAYS` (default 3).
* `achieved`: sent to the employee.
* `team_achieved`: sent to their manager.
* `creator_achieved`: sent to whoever set the target.
* `at_risk`: weekly to the manager, only when `SALES_TARGET_AT_RISK_ALERTS=true`.

Each notification is sent at most once (`sales_target_notifications`). Socket event: `sales_target_updated { targetId }`. Set `SALES_TARGET_CRON=false` to switch the jobs off.

## API

Same paths on `/api` (mobile) and `/admin` (web). Responses use `{ success, code, message, data }`.

| Method & path | Permission | Notes |
|---|---|---|
| `GET /sales-targets/access` | — | `{ enabled, scope, canCreate, canUpdate, canExport, statuses, definition }` |
| `GET /sales-targets/leaderboard` | view | dashboard filters + `search`, `page`, `limit` (≤ 100, default 10): one page of the ranked leaderboard (ranks over everyone), `pagination`, `totalPeople` |
| `GET /sales-targets/options/filters` | view | admin / manager: `{ periodTypes, periods (this/last week, month, quarter; this year, with labels), branches, teams }`; employee 403 |
| `GET /sales-targets/mine` | view | **Employee "My Sales Target"**: `current`, `currentTargets`, `upcoming`, `history`, `performance.series` (`?group=day\|week\|month`), `recentOrders` |
| `GET /sales-targets` | view | `?period=2026-W51\|2026-12\|2026-Q3\|2026` (quarters: financial year), `from`, `to`, `periodType`, `status` (comma list), `employeeId`, `teamId`, `managerId`, `departmentId`, `branchId`, `assignmentType`, `search`, `includeCancelled`, `page`, `limit` |
| `GET /sales-targets/:id` | view | target + live progress + `permissions { canEdit, canCancel }` |
| `GET /sales-targets/:id/orders` | view | orders and cancellations: `kind` counted / cancelled (struck through) / deducted, `countedAmount`, `note`, plus `summary` (`leadId` set when the order came from a lead) |
| `GET /sales-targets/:id/history` | view | CREATED / UPDATED / PERIOD_CHANGED / REASSIGNED / CANCELLED with old and new values |
| `GET /sales-targets/dashboard` | view | `?period`, `managerId`, `employeeId`, `group`: totals, gauge, leaderboard, series, attainment, teams, team targets, at-risk list, recent activity |
| `GET /sales-targets/team` | view | a manager's team (`?managerId` for admins) |
| `GET /sales-targets/employees/:userId` | view | one person (admin / manager) |
| `GET /sales-targets/reports` | view | `?type=employee\|team\|monthly\|quarterly\|yearly\|contribution\|achieved\|at_risk\|missed\|company` |
| `GET /sales-targets/export` | export | `.xlsx` with the sheets Definition, Targets, Contributions |
| `GET /sales-targets/options/assignees` | create | `{ employees, teams }` |
| `POST /sales-targets` | create | `{ name, periodType, period \| startDate+endDate, targetAmount?, targetOrderCount?, description?, assignmentType: "employee", employeeIds: [] }` or `{ …, assignmentType: "team", teamManagerId }`. Several employees create one target each, all or nothing. |
| `PATCH /sales-targets/:id` | update | name, period, amounts, description, `employeeId` / `teamManagerId` (reassign), or `{ status: "cancelled" }`. A target whose period has ended can only be cancelled. |
| `POST /sales-targets/:id/recalculate` | update | rebuilds the ledger |

Validation errors return 400 with `data.field`. Out-of-scope requests return 403 or 404. Duplicates return 409.

## Test cases

* Unit tests (`npm run test:unit`, `tests/unit/salesTargetRules.test.ts`): **U1–U15** cover dates and leap years, month ends, IST, validation, percentages and every status.
* API tests (`tests/api/salesTargets.test.mjs`, needs a running server on a safe DB with the migrations applied):
  * **A** access
  * **B** create and validation
  * **C** duplicates and concurrency
  * **D** edit, reassign, cancel and history
  * **E** manager and employee scope, id tampering
  * **F** achievement from real orders: draft, accept, team, idempotent, cancel, reject, notifications
  * **G** dashboard, reports, export and mobile routes

## Team split (equal / manager decides)

When a team target is created, `distribution` decides how it is shared out between the team's members (active employees and managers reporting to the team's manager; the manager owns the team target itself):

| `distribution` | What happens |
|---|---|
| `equal` | Every member gets an equal share at once. Paise / orders left over go one each to the first members, so the shares always add up exactly. Editing the team target re-splits it. |
| `manager` | No shares yet. The team's manager is notified and sets each member's share with `PUT /sales-targets/:id/split`. The shares can add up to the whole team target or to less (partial split), never more. |
| omitted | Not split (as before). |

A share is an ordinary employee target with `parentTargetId` = the team target: it shows in the member's targets (web and app), counts their own sale orders and is checked for overlaps like any other. Shares can't be edited or cancelled one by one; they follow the team target (cancelled with it, moved to its new dates). If a member already has an active target of that period type in those dates, the split is refused (409 `MEMBER_HAS_TARGET`) and nothing is saved.

`PUT /sales-targets/:id/split` (team's manager, the manager who set it, or an admin with update):

```json
{ "allocations": [ { "employeeId": 5, "targetAmount": 50000, "targetOrderCount": 4 }, { "employeeId": 12, "targetAmount": 40000, "targetOrderCount": 2 } ] }
```

A member left at 0 gets no share (an existing one is cancelled). Full or partial split are both allowed (`split.splitState`: none / partial / full); errors: 400 `SPLIT_OVER_TARGET` (shares more than the team target), `NOT_IN_TEAM`, `DUPLICATE_MEMBER`, `TARGET_ENDED`; 403 for anyone else. `GET /sales-targets/:id` of a team target returns `split`: `distribution`, `canSplit`, `balanced`, allocated / remaining totals and `members[]` (each with `share` and its progress, or `null`). A share's details carry `parentTarget: { id, name }`.
