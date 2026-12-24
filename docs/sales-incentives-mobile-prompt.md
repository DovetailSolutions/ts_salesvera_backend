# Prompt for the mobile developer (Flutter: dovesales_mobileflutter)

Copy everything below the line into your AI assistant, or use it as your task brief. Attach `docs/sales-incentives-mobile-api.md`.

---

You are working in the SalesVera Flutter app (`dovesales_mobileflutter`). The backend is ready. Build **only the mobile screens** for Sales Targets v2 and Incentives. The API contract is in the attached `sales-incentives-mobile-api.md`: follow it exactly and do not invent fields.

**Hard rules**
1. Do not do any money or target arithmetic on the phone. Show the numbers the API returns: `achievedAmount`, `pace.*`, `progress.earned`, statement totals and so on. Format rupees in Indian style (₹1,00,000.00).
2. Do not hide security behind the UI alone. Use `GET /api/sales-targets/access` to show or hide menus and buttons. Still handle 403 and 409 from every call, and show `message` from the response.
3. Keep the existing Sales Target screens working. Only add the new fields and screens.
4. Sales amounts are **net, before GST**. Show the caption "Before GST, after discounts" wherever an amount is shown.
5. Reuse the app's existing API client, auth, theme, state management and navigation. Add no new packages unless one is truly needed for charts. If the app already has a chart library, use it.
6. Every list needs loading, empty, error and pull-to-refresh states. Every write button shows a spinner and blocks a double tap.

**Screens to build**

*Employee*
- **Home card "Today's challenge"** from `GET /api/incentives/mine`: name, progress bar (`progress.progressPercent`), the text "₹{remainingToQualify.netAmount} more to earn …" from `summary`, a countdown to `window.end`, and "Earned ₹{earned}" when `qualified`.
- **My Targets** (existing screen): tabs by `lifecycleStatus` (ACTIVE / UPCOMING / CLOSED). Each card shows:
  - the `outcome` badge;
  - bar colour from `band` (red / amber / green);
  - percentage without a cap (130% is allowed);
  - product chips (`products`) for product targets;
  - quantity goal (`targetQuantity` + `quantityUnit`);
  - **Pace block:** planned per day, actual per day, required per day for the remaining days, ahead or behind (`aheadBy`, negative = behind, red).
- **Target detail:** add a chart from `GET /api/sales-targets/:id/series` with the cumulative achieved line and the planned line. Stop the achieved line where `future` is true.
- **Incentives tab:**
  - Active / Upcoming / Recently closed challenges (`/api/incentives/mine`). Tapping one opens `GET /api/incentives/rules/:id`.
  - "This month" statement (`/api/incentives/statement`): totals (earned, reversed, adjustments, net); entries list with a sign colour; an "Adjustment for {earningDate}" label when `kind == adjustment`.
  - A month picker for past months, with status OPEN / PENDING_FINALIZATION / FINALIZED.

*Manager* (everything above for themselves, plus):
- **Team tree** from `GET /api/sales-targets/dashboard/hierarchy`: their team's targets and each member's progress, with a period switcher (daily / weekly / monthly / quarterly / half-yearly / annual).
- **Team incentives** from `GET /api/incentives/statements`; tapping a person opens `statement?userId=`.
- **Create target for the team** (existing form) with these additions:
  - frequency picker with the new types (`daily`, `half_yearly` → `2026-H1`, `annual` → `FY2026`);
  - "All products / Specific products" switch with a product search (`/api/sales-targets/options/products`);
  - "One target per product / One combined target" (`productMode`);
  - optional quantity goal (only with products).
  - Show 409 `DUPLICATE_TARGET` as "Already has a target for this period" with a link to `conflictingTargetId`.

*Admin / Owner* (only if `access.incentives.manage` / `canBulkAssign`):
- **Challenge builder:**
  - form fields: name, date, window (whole day / from launch), products, conditions, reward (fixed or percent with an optional cap), stacking, recipients (people / team / everyone);
  - "Preview" calls `POST /api/incentives/rules/preview` and shows `summary`, `qualifiedNow` and `estimatedTotal`;
  - "Publish" calls `POST /api/incentives/rules` with `publish: true`;
  - a published rule is read-only, with a "Cancel challenge" button that asks for a reason.
- **Bulk targets:**
  - pick a CSV / XLSX, map its columns to row objects, then `POST /bulk/preview`;
  - show the valid and error rows, let the user choose "All or nothing" (`atomic`) or "Only valid rows" (`valid_only`), then `POST /bulk/commit`;
  - generate `idempotencyKey` (UUID) once per upload and reuse it when retrying.
- **Sales eligibility:** a list with switches (`/api/sales-targets/eligibility`).
- **Month close:** finalise a past month (with a confirm dialog).

**Notifications:** route by `data.kind` (see §4 of the API doc). `incentive_*` opens the rule (`data.ruleId`) or the statement. `TARGET_ENDED` opens the target (`data.targetId`).

**Done means**
- All of the above work against the demo company accounts (admin / manager / employee) on the dev backend.
- Employee: no create, edit, bulk or team buttons are visible. Calling those endpoints anyway returns 403, and the app handles it.
- Every amount on screen equals the API value.
- No hardcoded or sample data is left in real screens.
- Widget tests cover: pace block colours, statement sign colours, the bulk flow's error-row rendering, and the 409 duplicate message.
