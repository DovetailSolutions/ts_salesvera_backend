# Sales Target — how achievement is added (test cases)

Automated in `tests/api/salesTargetAchievement.test.mjs` (real HTTP, demo accounts).

```
ST_PASSWORD=... node --test --test-concurrency=1 tests/api/salesTargetAchievement.test.mjs
```

## How achievement is added

| Who sets the target | Assigned to | Which sale orders count |
|---|---|---|
| Admin | an employee | that employee's own orders |
| Admin | a manager (personal) | the manager's own orders only — **not** the team's |
| Admin | a team (manager's team) | every order of the manager and everyone reporting to them |
| Manager | one of his employees | that employee's own orders |
| Manager | his team, split (full or partial) | team target: the whole team's orders; each share: that member's own orders |

Rules for every target, whoever set it:

- An order belongs to its **owner** (the lead owner) and counts as soon as it is created (draft), on the order date in the target's period.
- Amount = net sales **before GST** (order lines after discounts, minus the order discount's pre-GST share). 1 order = 1 order.
- A cancelled, rejected or deleted order is taken off again.
- Leads and quotations never count.
- Employees can't change their own targets.

## Test cases

| ID | Flow | Steps | Expected |
|---|---|---|---|
| A1 | Admin → employee | Admin sets a target for Neha; an order owned by Neha is created | Neha's target +order amount (pre-GST), +1 order |
| A2 | Admin → manager (personal) | Same order as A1, Amit has a personal target | Amit's personal target unchanged |
| A3 | Admin → team | Same order as A1, Amit's team has a team target | Team target +amount, +1 order |
| A4 | Manager's own order | Order owned by Amit | Amit personal +1, team +1, Neha's target unchanged |
| A5 | GST excluded | Order for Neha with 18% GST on top | Only the pre-GST amount counts |
| A6 | Orders listed | Open the targets' orders | Neha's and Amit's orders listed with their owner and counted amount |
| A7 | Employee app | Neha opens `/api/sales-targets/mine` | Same achieved amount / orders as the admin sees |
| A8 | Cancel | Cancel Neha's order | Off Neha's target and the team target; Amit personal unchanged |
| A9 | Lead only | A lead for Neha, no order | Nothing changes |
| M1 | Manager → his employee | Amit sets targets for Neha and for his team ("Manager decides"); order owned by Neha | Neha's target +1, team target +1 |
| M2 | Visibility / no self-edit | Amit opens the target; Neha tries to edit it | Amit sees the same achievement; Neha gets 403 |
| M3 | Partial split | Amit gives only Neha a share of the team target | Split saved as `partial`; Neha's share counts her order; Amit's own order adds to the team target but not to Neha's share |
| M4 | Teammate without a share | Order owned by another team member | Team target +1; Neha's share unchanged |
| M5 | Cancel after split | Cancel Neha's order | Off her share and the team target |
| M6 | Manager's scope | Amit sets a target for someone outside his team | Refused (400 / 403) |

## Give part to employees (manager hand-off)

Automated in `tests/api/salesTargetHandOff.test.mjs`.

| ID | Case | Expected |
|---|---|---|
| H1 | Manager opens his own target | `canHandOff`; team listed; can give at most target − ₹0.01 / − 1 order |
| H2 | Admin / employee try it | Refused (403) |
| H3 | Give the whole target or more | 400 `HANDOFF_TOO_MUCH`, nothing changes |
| H4 | Give to someone outside his team | 403 `ASSIGNEE_NOT_ALLOWED` |
| H5 | Give ₹30,000 + 3 to Neha, ₹20,000 + 2 to a teammate (target ₹1,00,000 / 10) | They get their own targets (same period, set by the manager); his target becomes ₹50,000 / 5; total stays ₹1,00,000; history `HANDED_OFF` |
| H6 | Give Neha a second part for the same period | 409 `DUPLICATE_TARGET`; she shows as already having a target |
| H7 | Neha makes an order | Counts on her part, not on the manager's target |
| H8 | Team target / ended target | Refused `HANDOFF_NOT_ALLOWED` |

## Test data

Targets are named `QA-ACH-<run> …` and cancelled at the end; QA sale orders are cancelled; QA leads that are still open are marked lost. Each run creates "new target" notifications for the demo accounts.

Last run (23 Dec 2026, local backend, demo company): **15 / 15 pass**.
