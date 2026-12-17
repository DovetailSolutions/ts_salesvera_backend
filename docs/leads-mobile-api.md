# Leads (Basic CRM) — Mobile API Guide

All mobile calls use the **`/api`** prefix and a Bearer token from the mobile login.
Every JSON response has the same envelope:

```json
{ "success": true, "code": 200, "message": "…", "data": { … } }
```

On error: `success: false`, `code` = HTTP status, `message` = text you can show to the user, and for business errors `data.code` = a machine code (see [Error codes](#error-codes)).

```bash
BASE=http://localhost:4800      # use your server URL in the app
```

---

## Who can use Leads in the app

| Role | Leads in the app? | Sees | Can move leads |
|---|---|---|---|
| **Employee** | Only when the admin turned Leads **on** for them | Only their own leads | No |
| **Manager** | Always | Own leads + their team's | Yes, within their team |
| Admin / Owner | Web only (works on `/api` too) | Whole company | Yes, anyone in the company |

- When Leads is **off** for an employee, every Leads API returns **403** with `data.code = "LEADS_DISABLED"`. Their leads are kept, and the admin and their manager can still see them.
- **Employees can use Leads on the web too** (My Leads, My Lead Dashboard), with the same rules as the app: their own leads only, and only while the admin has Leads switched on.

---

## 1. Login

```bash
curl -X POST $BASE/api/login -H "Content-Type: application/json" \
  -d '{"email":"employee@salesverademo.com","password":"<password>"}'
```

**Response** `data`: `{ accessToken, refreshToken, user }`. Send `Authorization: Bearer <accessToken>` on every call below.
This is the existing login. Keep sending `deviceToken` (FCM) and the device fields as the app already does, because push notifications for leads go to that device token.

```bash
TOKEN=<accessToken>
```

---

## 2. Should the app show the Leads menu?

```bash
curl $BASE/api/getprofile   -H "Authorization: Bearer $TOKEN"   # → data.leadsEnabled (true/false)
curl $BASE/api/leads/access -H "Authorization: Bearer $TOKEN"
```

`/api/leads/access` is the **one call to make when the app opens**. It never returns 403, so it's safe to call even when Leads is off.

```json
{
  "enabled": true,              // show the Leads menu?
  "leadsEnabled": true,         // employee flag (null for managers: always on)
  "role": "employee",
  "canViewTeam": false,         // manager → true: show "Team" filter / owner names
  "canMove": false,             // manager → true: show "Move Lead"
  "canExport": false,
  "statuses": ["new","contacted","interested","won","lost"],   // statuses the user can pick by hand
  "sources": [{"value":"walk_in","label":"Walk-in"}, {"value":"referral","label":"Referral"},
              {"value":"call","label":"Call"}, {"value":"visit","label":"Visit"}, {"value":"other","label":"Other"}]
}
```

**Live switch-off:** when the admin changes the switch, the server emits the socket event **`modules_updated`** to that user's room (`user_<id>`, the same socket the app already uses for notifications):

```json
{ "modules": { "leads": false }, "at": "2026-12-14T06:30:00.000Z" }
```

When `leads` is false, hide the menu and close any open Leads screen. If the socket isn't connected, the next `/api/leads/access` call or profile load picks up the change.

---

## 3. Lead list

```bash
curl "$BASE/api/leads/mine?page=1&limit=20"    -H "Authorization: Bearer $TOKEN"   # my leads
curl "$BASE/api/leads?page=1&limit=20"         -H "Authorization: Bearer $TOKEN"   # manager: self + team
curl "$BASE/api/leads/mine?followUp=today"     -H "Authorization: Bearer $TOKEN"
curl "$BASE/api/leads?status=new,contacted&source=walk_in&search=rakesh" -H "Authorization: Bearer $TOKEN"
```

- `/leads/mine` returns only the logged-in user's leads, for every role.
- `/leads` returns everything the user is allowed to see (an employee's own leads, or a manager's own plus the team's).

| Query | Values |
|---|---|
| `status` | one or more of `new,contacted,interested,won,lost` (comma-separated) |
| `source` | `walk_in` · `referral` · `call` · `visit` · `other` |
| `owner` | user id (manager: only self or a team member, anyone else → empty list) |
| `from`, `to` | `YYYY-MM-DD`, filters on the **created** date, India time |
| `followUp` | `today` · `overdue` · `upcoming` (open leads only) |
| `search` | customer name, company, phone or email |
| `page`, `limit` | default `1`, `20` · max `limit` 100 |

**Response** `data`:

```json
{
  "items": [{
    "id": 8, "status": "new", "statusLabel": "New",
    "source": "call", "sourceLabel": "Call",
    "notes": "Assigned by admin.", "nextFollowUpDate": "2026-12-15",
    "createdAt": "…", "updatedAt": "…", "wonAt": null,
    "customerId": 643, "customerName": "Rakesh Gupta", "contactPerson": "Rakesh Gupta",
    "phone": "9800005820", "countryCode": "+91", "customerEmail": null, "customerCity": "Chandigarh",
    "owner": { "id": 5, "name": "Neha Singh", "role": "employee" },
    "productCount": 2,
    "salesOrder": null              // after Won: { id, number, status, totalValue, createdAt }
  }],
  "pagination": { "page": 1, "limit": 20, "total": 12, "totalPages": 1 }
}
```

**UI tips:**
- Show a status chip. Show the follow-up date in **red** when it's in the past and the lead is still open, and in amber when it's today.
- Make the phone number a tap-to-call link (`tel:+919800005820`).

---

## 4. Lead details

```bash
curl $BASE/api/leads/3 -H "Authorization: Bearer $TOKEN"
```

This returns everything in the list item, plus:

```json
{
  "customer": { "id", "name", "companyName", "mobile", "countryCode", "email", "city", "state",
                "country", "pincode", "address", "gstNumber", "panNumber", "customerType" },
  "createdBy": { "id": 5, "name": "Neha Singh" },
  "products": [{
    "lineId": 4, "productId": 6, "name": "Ergonomic Office Chair", "quantity": 3,
    "price": 8900, "gst": 18, "unit": "nos", "categoryName": "Office Supplies",
    "inInventory": true,             // false = item was deleted from inventory since
    "trackStock": true, "stockQuantity": 19, "lineValue": 26700
  }],
  "history": [{
    "id": 4, "event": "CREATED",     // CREATED | STATUS_CHANGE | MOVED | UPDATED
    "oldValue": null, "newValue": "new", "oldLabel": null, "newLabel": "new",
    "changedAt": "…", "changedBy": { "id": 5, "name": "Neha Singh" },
    "meta": { … }                    // STATUS_CHANGE: { note } · MOVED: { reason } · UPDATED: { changes }
  }],
  "permissions": {                   // drive the buttons from this, don't re-implement the rules
    "canEdit": true, "canChangeStatus": true, "canMove": false,
    "canCreateSalesOrder": true,
    "allowedStatuses": ["contacted","interested","won","lost"]   // every status except the current one
  }                                  // all false / [] once the lead has its sales order (closed)
}
```

- For **MOVED** history entries, `oldLabel` and `newLabel` hold the previous and new owner's names.
- `price` and `lineValue` use **today's inventory price**. The real price is fixed when the sales order is created.
- Leads the user can't see return **404**, not 403, so the app never learns that another person's lead exists.

---

## 5. Pickers for the Add/Edit Lead form

```bash
curl "$BASE/api/leads/options/customers?search=raj&limit=20" -H "Authorization: Bearer $TOKEN"
curl "$BASE/api/leads/options/products?search=chair&limit=20" -H "Authorization: Bearer $TOKEN"
curl  $BASE/api/leads/options/owners -H "Authorization: Bearer $TOKEN"
```

- **Customers** are the company's existing clients: `{ id, name, companyName, mobile, countryCode, email, city, state, … }`. Search by name, company, phone or email.
- **Products** are the company's inventory: `{ id, name, price, gst, unit, categoryName, trackStock, stockQuantity, … }`. Show the price and stock for information only, because a lead never changes stock.
- **Owners** are for managers only: themselves (`isSelf: true`) plus team members who have Leads switched on. Hide this picker for employees.

---

## 6. Add a new customer (existing API)

When the customer isn't in the list, use the **existing** "Add New Customer" API. Don't build a new one. Then use the returned `data.id` as `customerId`.

```bash
curl -X POST $BASE/api/create-client -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"Ravi Kumar","companyName":"Ravi Traders","mobile":"9876543210","state":"Maharashtra","country":"India"}'
```

`mobile` must be a valid 10-digit Indian number.

---

## 7. Create a lead

```bash
curl -X POST $BASE/api/leads -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{
    "customerId": 643,
    "products": [{ "productId": 12, "quantity": 2 }],
    "source": "walk_in",
    "notes": "Asked for quote",
    "nextFollowUpDate": "2026-12-16",
    "requestKey": "6f1c2a7e-…"
  }'
```

| Field | Required | Rules |
|---|---|---|
| `customerId` | ✔ | must be a customer of the company |
| `products` | – | inventory items only, `quantity > 0`, max 50 lines; the same product twice is merged |
| `source` | – | default `other` |
| `notes` | – | max 2000 characters |
| `nextFollowUpDate` | – | `YYYY-MM-DD`, today or later |
| `ownerId` | – | **manager only**: self (default) or a team member with Leads on. Employees are always the owner. |
| `requestKey` | recommended | generate a UUID when the form opens. Retrying with the same key returns the same lead (200) instead of a duplicate. |

- **Success:** `201` with the full lead (same shape as details). The new lead is always **New**.
- **Duplicate check (per product):** a customer can have several open leads with the same owner, as long as each new lead brings at least one product that isn't already on one of their open leads (New, Contacted or Interested).
  - **Every product is already on an open lead:** `409 DUPLICATE_OPEN_LEAD`, with a message such as *"This customer already has an open lead for Ergonomic Office Chair. Edit that lead to change the quantity."* and `data = { code, leadId, productIds }`. Offer "Open existing lead" (`data.leadId`).
  - **A lead without products:** refused while the customer has any open lead with the same owner.
  - **Won or Lost leads** don't count, so a new lead for the same customer is always allowed after them.
- **Notification:** if a manager creates a lead *for* a team member, that person gets a "New Lead Assigned" notification.

---

## 8. Edit a lead

```bash
curl -X PATCH $BASE/api/leads/1 -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"products":[{"productId":12,"quantity":5}],"notes":"Updated","nextFollowUpDate":"2026-12-18"}'
```

- **Editable fields:** `products`, `notes`, `nextFollowUpDate` and `source`. Send only what changed.
- **`products` replaces the whole list.** Send every line you want to keep, so leaving a line out removes it.
- **Fields that are refused** (400):
  - customer fields: customer details are edited on the customer itself;
  - `status`: use the status API;
  - `ownerId`: use move.
- **Closed leads** (a sales order was created from them): editing returns 409 `LEAD_CLOSED`. A lead marked Won by hand that has no order yet can still be edited.
- An `UPDATED` history entry is written with the changed fields.

---

## 9. Change status

```bash
curl -X POST $BASE/api/leads/1/status -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"contacted","note":"Spoke on phone"}'
```

```
New ─→ Contacted ─→ Interested ─→ Won (by hand) ─→ Create Sales Order ─→ closed for good
  │                                   ↑
  │                                   └── or create the sales order directly from any open status → Won + closed
  └──────────┴────────────┴──→ Lost ─→ can be reopened to New / Contacted / Interested / Won
```

- **Allowed by hand:** all five statuses (`new`, `contacted`, `interested`, `won`, `lost`), in any order, including reopening a Lost lead. Use `permissions.allowedStatuses` from the details call.
- **Won by hand:**
  - `wonAt` is set, but the lead is **not closed yet**. It can still be edited, moved or changed back.
  - The next step is **Create Sales Order** (section 11), so prompt the user to do it.
  - In the dashboard, the lead counts as Won right away; its order value counts once the order exists.
- **Closed:** once a sales order exists for the lead, nothing can change. Status change, edit and move all return 409 `LEAD_CLOSED`.
- **Same status as now:** 400 `SAME_STATUS`.
- `note` is optional (max 2000 characters) and is saved in the history with who made the change and when.

---

## 10. Dashboard

```bash
curl "$BASE/api/leads/dashboard?from=2026-12-01&to=2026-12-14" -H "Authorization: Bearer $TOKEN"
```

**Filters:**
- `from` and `to` filter on the created date, India time.
- `source`.
- `owner`: managers only.

**Scope:**
- An employee's dashboard covers their own leads.
- A manager's covers their own plus their team's.
- Managers can add `?scope=mine` to see only their own.

```json
{
  "today": "2026-12-14",
  "total": 20,
  "counts": { "new": 10, "contacted": 3, "interested": 0, "won": 6, "lost": 1 },
  "conversionRate": 30,            // won ÷ total × 100, one decimal
  "orderValue": 206700,            // total of sales orders created from these leads (cancelled/deleted excluded)
  "followUps": { "dueToday": 2, "overdue": 0 },
  "employeePerformance": [         // managers only (empty for employees)
    { "ownerId": 5, "name": "Neha Singh", "role": "employee",
      "total": 12, "won": 3, "lost": 1, "open": 8, "conversionRate": 25, "orderValue": 116700 }
  ]
}
```

Make each card tappable, and have it open the list with the matching filter. For example, "Due today" opens `/leads/mine?followUp=today` and "Won" opens `?status=won`.

### Employee performance paging

`employeePerformance` can be loaded 10 people at a time. Add `perfPage` (1, 2, 3…) to the same call. All the other filters still apply.

```bash
curl "$BASE/api/leads/dashboard?perfPage=1&from=2026-12-01&to=2026-12-31" -H "Authorization: Bearer $TOKEN"
```

```json
{
  "total": 79,
  "counts": { "new": 13, "contacted": 7, "interested": 0, "won": 57, "lost": 2 },
  "conversionRate": 72.2,
  "orderValue": 1030752,
  "followUps": { "dueToday": 1, "overdue": 5 },
  "employeePerformance": [        // at most 10 rows: this page only
    { "ownerId": 5,  "name": "Neha Singh",   "role": "employee", "total": 54, "won": 40, "lost": 2, "open": 12, "conversionRate": 74.1, "orderValue": 722502 },
    { "ownerId": 65, "name": "Aadhya Reddy", "role": "employee", "total": 9,  "won": 7,  "lost": 0, "open": 2,  "conversionRate": 77.8, "orderValue": 166450 }
  ],
  "employeePerformancePagination": {
    "page": 1,          // the page you asked for
    "limit": 10,        // fixed: 10 people per page
    "total": 10,        // people with leads in these filters
    "totalPages": 1,
    "hasPrev": false,
    "hasNext": false
  }
}
```

**Rules:**
- **Page size is fixed at 10.** There is no `limit` parameter.
- **Order:** most won first, then most leads, then by user id. The order is stable, so pages don't repeat or skip people.
- **The cards don't change.** `total`, `counts`, `conversionRate`, `orderValue` and `followUps` always cover all the leads in scope, never just the people on this page.
- **Without `perfPage`**, the full list comes back unpaged and `employeePerformancePagination` is left out. Older app versions keep working.
- **A missing, zero or non-number `perfPage`** (for example `perfPage=abc`) is treated as page 1.
- **A page past the end** returns `employeePerformance: []`, with `hasNext: false`.
- **Employees, and `scope=mine`,** always get `employeePerformance: []` and pagination with `total: 0`. The app should hide the section for them.

**In the app:**
- Show the first page with `perfPage=1`.
- Use **Load more** or infinite scroll: while `hasNext` is true, call again with `perfPage = page + 1` and add the rows to the list.
- When filters change, start again from `perfPage=1`.

---

## 11. Create a sales order from a lead → lead becomes Won

**Step 1: get the pre-filled order**

```bash
curl $BASE/api/leads/1/sales-order/prefill -H "Authorization: Bearer $TOKEN"
```

```json
{
  "leadId": 1, "customerId": 650, "customerName": "Neeraj Arora",
  "billTo": { "name", "email", "mobile", "address", "city", "state", "country", "pincode", "gstNumber", "panNumber" },
  "items": [{ "itemName": "A4 Copier Paper (Box of 5)", "category": "Office Supplies", "categoryId": 2,
              "subCategoryId": 5, "quantity": 2, "rate": 1450, "gst": 12, "discount": 0,
              "trackStock": true, "stockQuantity": 170, "allowOutOfStock": false }],
  "removedProducts": []           // lead products no longer in inventory (show a warning)
}
```

Open the app's **existing sales order screen** with these values. The user can still change quantities, rates, discount and so on before saving.

**Step 2: save it**

```bash
curl -X POST $BASE/api/leads/1/sales-order -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{
    "customerName": "Neeraj Arora", "billToName": "Neeraj Arora", "status": "draft",
    "items": [{ "index": 1, "subCategoryId": 5, "itemName": "A4 Copier Paper (Box of 5)",
                "category": "Office Supplies", "quantity": 2, "rate": 1450, "gst": 12, "value": 2900 }],
    "subTotal": 2900, "totalValue": 2900
  }'
```

The body is **the same as the app's normal "add sale order" request**. Only the URL is different.

**On success (201)**, `data = { salesOrder, lead }`. Everything below happens in **one transaction**:
1. The sales order is created with the next order number. It belongs to the **lead owner**, so it counts in their sales.
2. Stock is handled exactly as for any other sales order.
3. The lead becomes **Won** (if it wasn't already), the order is linked (`lead.salesOrder`), and the lead is **closed**.
   - **Lead was open:** a `STATUS_CHANGE` history entry is written (→ Won, with the order number) and `wonAt` is set.
   - **Lead was already Won by hand:** the existing `wonAt` is kept, and an `UPDATED` history entry records the new sales order.

**Rules:**
- **Order fails** (validation, stock and so on): nothing changes, and the lead keeps its status.
- **Second order for the same lead:** 409 `LEAD_ALREADY_WON`. Double taps are safe, because only one order is ever created.
- **Employee orders** are saved as `draft`, the same as the app's normal sales orders for employees.
- **Access:** the user needs the existing *Sales Order → create* permission, and the existing trusted-device check applies. Send the same `x-device-id` / `x-device-name` / `x-device-type` headers the app already sends for sales orders.

---

## 12. Move a lead (managers only)

```bash
curl -X POST $BASE/api/leads/6/move -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"ownerId":53,"reason":"Closer to customer"}'
```

- **New owner:** must be the manager or someone in their team, and must have Leads on. Pick them from `/api/leads/options/owners`.
- **What stays:** status, products, notes and history are kept, and a `MOVED` history entry is added with the reason.
- **Owners:** the new owner gets a **"Lead Moved To You"** notification. The old owner no longer sees the lead.
- **Refusals:**
  - employee tries to move: 403;
  - target outside the team: 403 `OWNER_NOT_ELIGIBLE`;
  - target has Leads off: 400 `OWNER_LEADS_DISABLED`;
  - same owner: 400 `SAME_OWNER`;
  - lead is closed (has its sales order): 409 `LEAD_CLOSED`.

---

## 13. Notifications

```bash
curl "$BASE/api/notifications?limit=20" -H "Authorization: Bearer $TOKEN"
```

Lead notifications use the existing notification list, socket and Firebase push, with `type: "lead"`:

```json
{
  "type": "lead", "title": "Lead Moved To You",
  "body": "Priya Sharma moved the lead for Rakesh Gupta to you (from Aarav Sharma).",
  "data": { "event": "lead_moved",          // or "lead_assigned"
            "leadId": "8", "customerName": "Rakesh Gupta",
            "actorId": "3", "actorName": "Priya Sharma",
            "previousOwnerId": "53", "previousOwnerName": "Aarav Sharma",
            "newOwnerId": "5", "at": "2026-12-14T06:27:43.078Z" }
}
```

When the user taps a notification with `type === "lead"`, open **Lead Details** for `data.leadId`. All values in push `data` are strings (an FCM rule), so convert to a number where needed.

---

## Error codes

| HTTP | `data.code` | Meaning / what the app should do |
|---|---|---|
| 401 | – | Token missing, expired or invalid: refresh the token or log in again |
| 403 | `LEADS_DISABLED` | Admin turned Leads off for this employee: hide the menu |
| 403 | `OWNER_NOT_ELIGIBLE` | Chosen owner is outside the user's scope |
| 400 | `OWNER_LEADS_DISABLED` | Chosen owner doesn't have Leads on |
| 400 | `SAME_STATUS` / `SAME_OWNER` | Nothing to change |
| 400 | `CUSTOMER_NOT_FOUND` / `PRODUCT_NOT_FOUND` | Customer or product isn't in the company |
| 400 | – | Any other validation error: show `message` |
| 404 | – | Lead doesn't exist or the user can't see it |
| 409 | `DUPLICATE_OPEN_LEAD` | Every product is already on an open lead of this customer + owner (`data.leadId`, `data.productIds`): offer to open that lead |
| 409 | `LEAD_CLOSED` | Lead has its sales order: read-only |
| 409 | `LEAD_ALREADY_WON` | A sales order already exists for this lead |

---

## Prompt for building the mobile screens

Copy the prompt below into the AI assistant or task description for the mobile app developer.

```text
Add a "Leads" (Basic CRM) module to our existing SalesVera mobile app. The backend is done; use
only the APIs in docs/leads-mobile-api.md (all under /api, Bearer token from the existing login).
Follow the app's existing architecture, state management, API client, theme, components and
navigation. Do not change any existing feature; reuse existing screens wherever noted.

WHO SEES IT
- On app start / resume, call GET /api/leads/access. Show the "Leads" menu only if data.enabled.
- Listen on the existing socket for "modules_updated"; if modules.leads is false, hide the menu
  and pop any open Leads screen. Any Leads API returning 403 with data.code "LEADS_DISABLED" does
  the same and shows "Leads is not enabled for your account. Contact your admin."
- Employee: own leads only. Manager (data.canViewTeam): own + team, with an owner filter,
  owner name on each card, and Move Lead (data.canMove).

SCREENS
1. Leads Dashboard: cards for Total, New, Contacted, Interested, Won, Lost, Conversion %
   (from API, don't compute), Order Value (₹, Indian format), Follow-ups Due Today, Overdue.
   Date-range filter (Today / This week / This month / custom) and source filter; manager also
   gets an owner filter and an "Employee performance" list. Tapping a card opens the list
   with the matching filter. GET /api/leads/dashboard.
2. Leads List: GET /api/leads/mine (employee) or /api/leads (manager), paginated with
   infinite scroll (limit 20), pull-to-refresh, search box (debounced 400 ms), filter chips
   for status (multi), source, follow-up (today / overdue / upcoming). Card: customer name, phone
   (tap to call), status chip, source, product count, next follow-up (red if overdue and
   open, amber if today), owner name for managers, "Won · SO <number>" when linked.
   Empty and error states with retry. FAB "Add Lead".
3. Add / Edit Lead form:
   - Customer: searchable picker (GET /api/leads/options/customers?search=) plus an
     "Add New Customer" action that opens the app's EXISTING add-customer screen
     (POST /api/create-client) and selects the created customer. Customer can't change on edit.
   - Products: searchable inventory picker (GET /api/leads/options/products) and quantity
     stepper per line (> 0, decimals allowed); remove line; show price and stock as information.
   - Source: Walk-in / Referral / Call / Visit / Other (from access.sources).
   - Next follow-up date: date picker, minimum today, can be cleared.
   - Notes: multiline, max 2000.
   - Manager only: owner picker (GET /api/leads/options/owners, default "Me").
   - Create: POST /api/leads with a requestKey UUID generated when the form opens (keep it
     on retry). Edit: PATCH /api/leads/:id sending only changed fields; products replaces the
     whole list. The same customer may have several open leads as long as each new one adds
     at least one product not already on their open leads; on 409 DUPLICATE_OPEN_LEAD show the
     message (it names the products) and offer "Open existing lead" (data.leadId).
   - Disable the Save button while saving; validate before sending; show server messages.
4. Lead Details (GET /api/leads/:id): header with customer + status chip; customer card
   (tap-to-call, email, address); products table with quantity, price and line value plus estimated total
   (warn when inInventory is false); source, owner, created by/at, next follow-up, notes;
   linked sales order card when it has one; history timeline (CREATED, STATUS_CHANGE with old→new
   + note, MOVED with oldLabel→newLabel + reason, UPDATED with changed fields), each with actor
   and date-time in IST. Buttons come only from data.permissions:
   Edit (canEdit), Change Status (canChangeStatus), Move (canMove), Create Sales Order
   (canCreateSalesOrder). A lead is read-only once it has its sales order. If status is "won"
   but there is no salesOrder yet, show a banner "Won, create the sales order" with the
   Create Sales Order button highlighted.
5. Change Status sheet: options = permissions.allowedStatuses (includes Won), optional note
   (max 2000). POST /api/leads/:id/status. When the user picks Won, after success offer
   "Create sales order now?" and open screen 7.
6. Move Lead sheet (manager): owner picker from /api/leads/options/owners excluding the current
   owner, optional reason, confirm dialog. POST /api/leads/:id/move.
7. Create Sales Order: GET /api/leads/:id/sales-order/prefill, then open the app's EXISTING
   sales order screen pre-filled with customer/billTo and items (warn about removedProducts).
   On submit, send the same body that screen normally sends, but to
   POST /api/leads/:id/sales-order (keep sending the existing device headers). On 201 show
   "Sales order <number> created, lead marked Won" and refresh details. On 409
   LEAD_ALREADY_WON refresh and show the linked order. Guard against double taps.

NOTIFICATIONS
- Notifications with type "lead" (event lead_assigned / lead_moved) use a "target" icon and
  open Lead Details for data.leadId (string → number), both from the notification list and
  from a tapped Firebase push (foreground, background and app closed).

GENERAL
- Show the API's "message" for errors; 404 → "This lead is no longer available to you" and go back.
- Dates are YYYY-MM-DD from the API; display in IST, e.g. "15 Dec 2026"; date-times "15 Dec 2026, 11:57 AM".
- Amounts in ₹ with Indian grouping (₹2,06,700).
- After any create/edit/status/move/order, refresh the list and dashboard.
- No hard-coded or dummy data; everything comes from the API.
- Test with the demo employee (Leads on/off) and the demo manager: list scope, create (with a new
  customer too), duplicate open lead (same products refused, a new product allowed), edit products,
  every status change including Lost → reopen, Won by hand → still editable → create sales order
  → closed, sales order straight from an open lead → Won + closed, move (manager), notifications
  open the lead, and the menu disappearing when the admin turns Leads off.
```
