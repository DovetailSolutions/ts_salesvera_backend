# Sales Target Management

Backend: `src/modules/salesTarget/` · migrations `0066`–`0068` · web: `src/pages/salesTargets/` (frontend repo).

## Roles

| Role | Web | Mobile app | Scope | Can write |
|---|---|---|---|---|
| Owner (`user`) / Admin | yes | yes | whole company | create, edit, cancel, export |
| Manager | yes | yes | self + reporting tree | view, export by default; create/edit **only if granted** `sales-target:create/update`, only for their own team, never themselves, and only targets they created |
| Employee | **no** (403 `SALES_TARGET_MOBILE_ONLY`) | yes | own targets only | nothing |

Permissions (`sales-target`): `view`, `create`, `update`, `export`. Every route checks the JWT, role, company and mobile-only rule, then the permission. Every row is checked against the caller's scope again, so a changed id returns 404.

## How achievement is calculated

* **Counted orders**: sale orders (`quotations`) of the same company with status **accepted**, whose IST order date (`createdAt`) is inside the target period, owned (`quotations.userId`) by the employee, or for a team target by the manager or anyone below them. An order created from a lead belongs to the lead's owner.
* **Never counted**: draft, imported, sent, rejected, cancelled and deleted orders, plus leads and quotations / proforma invoices.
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
| `GET /sales-targets/mine` | view | **Employee "My Sales Target"**: `current`, `currentTargets`, `upcoming`, `history`, `performance.series` (`?group=day\|week\|month`), `recentOrders` |
| `GET /sales-targets` | view | `?period=2026-12\|2026-Q4\|2026`, `from`, `to`, `periodType`, `status` (comma list), `employeeId`, `teamId`, `managerId`, `departmentId`, `branchId`, `assignmentType`, `search`, `includeCancelled`, `page`, `limit` |
| `GET /sales-targets/:id` | view | target + live progress + `permissions { canEdit, canCancel }` |
| `GET /sales-targets/:id/orders` | view | the counted sale orders (`leadId` set when the order came from a lead) |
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
