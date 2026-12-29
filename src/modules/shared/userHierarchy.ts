import { Op, QueryTypes } from "sequelize";
import { sequelize, User, Company, CompanyManager, CompanyAdmin, Branch, UserBranch } from "../../config/dbConnection";

type UserWithChildren = any & {
  createdUsers?: UserWithChildren[];
};

// Drops users the owner deleted (status "delete") from a team id list — for
// people lists (headcount, attendance, leave, expenses). Business records
// (sale orders, invoices) keep using the full list so past sales stay.
export async function dropDeletedUserIds(ids: number[]): Promise<number[]> {
  if (!Array.isArray(ids) || ids.length === 0) return ids;
  const deleted = (await User.findAll({
    where: { id: { [Op.in]: ids.map(Number) }, status: "delete" },
    attributes: ["id"],
    raw: true,
  })) as any[];
  if (!deleted.length) return ids;
  const drop = new Set(deleted.map((r) => Number(r.id)));
  return ids.filter((id) => !drop.has(Number(id)));
}

// An admin never sees or manages another admin of the company — only the
// owner ("user") and super_admin do. People/HR lists and user-edit checks
// pass their team ids through this; for any caller who isn't an admin the
// ids come back unchanged. Business-record lookups (clients, quotations,
// orders, meetings, reports) deliberately don't, so co-admins' records stay
// shared as before.
export async function dropFellowAdmins(callerId: number | string, ids: number[]): Promise<number[]> {
  if (!Array.isArray(ids) || ids.length === 0) return ids;
  // PERF: one query — the caller's own row plus every admin among `ids`.
  const cid = Number(callerId);
  const rows = (await User.findAll({
    where: {
      [Op.or]: [{ id: cid }, { id: { [Op.in]: ids.map(Number) }, role: "admin" }],
    },
    attributes: ["id", "role"],
    raw: true,
  })) as any[];
  const caller = rows.find((r) => Number(r.id) === cid);
  if (caller?.role !== "admin") return ids;
  const drop = new Set(rows.filter((r) => r.role === "admin" && Number(r.id) !== cid).map((r) => Number(r.id)));
  if (drop.size === 0) return ids;
  return ids.filter((id) => !drop.has(Number(id)));
}

// Walks the createdBy/createdUsers self-referential chain to collect every
// user (at any depth) that the given userId created, directly or through an
// intermediate manager. Used throughout admin/leave/attendance/expense
// endpoints to scope "my team" queries — extracted verbatim from admin.ts.
export async function getAllChildUserIds(userId: number): Promise<number[]> {
  const result = new Set<number>();

  async function fetchLevel(id: number) {
    const user = (await User.findByPk(id, {
      include: [
        {
          model: User,
          as: "createdUsers",
          attributes: ["id"],
          through: { attributes: [] },
        },
      ],
    })) as UserWithChildren;

    if (!user?.createdUsers) return;

    for (const child of user.createdUsers) {
      if (!result.has(child.id)) {
        result.add(child.id);
        await fetchLevel(child.id);
      }
    }
  }

  await fetchLevel(userId);

  return Array.from(result);
}

// ── Company-scoped team resolution ──────────────────────────────────────
//
// getAllChildUserIds above answers "who did this user create, recursively"
// — a pure who-created-whom hierarchy with NO notion of which company any
// of those people belong to. That's the right answer for a single-company
// tenant, but it silently leaks across companies the moment an admin or
// manager is assigned to more than one (a supported, real scenario via the
// CompanyAdmin/CompanyManager junctions + switch-company): the caller keeps
// seeing every person they ever created, including employees of a company
// they aren't currently acting in.
//
// resolveCompanyEmployeeIds (companyAccess.ts) answers the complementary
// question — "who belongs to THIS company" — but can't be used on its own
// for team scoping either: it resolves employees purely via
// User.branchId, and branchId is not reliably populated on older accounts
// (verified: a large share of existing users have branchId = null). Hard-
// intersecting with it would silently HIDE those legitimate team members.
//
// So this helper deliberately fails OPEN, not closed: it removes only the
// users it can POSITIVELY prove belong to a different company, and keeps
// anyone whose company membership is indeterminate. That fixes the real
// leak (people demonstrably in another company) without breaking access to
// anyone whose data is merely incomplete.
//
// A user's company membership is collected from every available signal —
// their branch's companyId, the CompanyManager/CompanyAdmin junctions, and
// Company.adminId/Company.userId ownership. A user legitimately linked to
// several companies (e.g. a manager assigned to two) stays visible in each
// of them.
export const collectUserCompanyIds = async (
  userIds: number[],
  // Cycle/runaway guard for the creator-chain fallback below. A malformed
  // creator loop in the data (A created B, B created A) would otherwise
  // recurse forever; `visited` makes each account resolvable at most once
  // per top-level call, and the depth cap bounds a pathologically deep tree.
  visited: Set<number> = new Set<number>(),
  depth = 0
): Promise<Map<number, Set<number>>> => {
  const map = new Map<number, Set<number>>();
  if (userIds.length === 0 || depth > 10) return map;
  userIds.forEach((id) => visited.add(Number(id)));

  const add = (userId: number, companyId: number | null | undefined) => {
    if (companyId == null) return;
    if (!map.has(userId)) map.set(userId, new Set<number>());
    map.get(userId)!.add(Number(companyId));
  };

  // All independent of each other (none needs another's result), so they go
  // in one round trip instead of being awaited one-by-one — on a remote DB
  // each extra sequential round trip was adding real wall-clock latency.
  // `allocated` (multi-branch junction) used to be fetched only after
  // `branches` resolved even though it only depends on `userIds`, which was
  // already known here.
  const [users, managerLinks, adminLinks, ownedOrAdminedCompanies, allocated] = await Promise.all([
    (User as any).findAll({ where: { id: { [Op.in]: userIds } }, attributes: ["id", "branchId"] }),
    (CompanyManager as any).findAll({ where: { managerId: { [Op.in]: userIds } }, attributes: ["managerId", "companyId"] }),
    (CompanyAdmin as any).findAll({ where: { adminId: { [Op.in]: userIds } }, attributes: ["adminId", "companyId"] }),
    (Company as any).findAll({
      where: { [Op.or]: [{ adminId: { [Op.in]: userIds } }, { userId: { [Op.in]: userIds } }] },
      attributes: ["id", "adminId", "userId"],
    }),
    // Additional branches from the multi-branch allocation junction — an
    // admin/manager may hold several branches (User.branchId only records
    // their primary one), and each of those branches implies membership of
    // its company. Without this, allocating a second branch would leave the
    // user unable to see that branch's company data.
    (UserBranch as any).findAll({ where: { userId: { [Op.in]: userIds } }, attributes: ["userId", "branchId"] }),
  ]);

  // Branch membership (the primary signal for employees) — one combined
  // lookup for every branch referenced by either signal, instead of a
  // second round trip for whatever the allocation junction added.
  const branchIds = Array.from(
    new Set(
      [...users.map((u: any) => u.branchId), ...allocated.map((r: any) => r.branchId)]
        .filter((b: any) => b != null)
        .map((b: any) => Number(b))
    )
  );
  const branches: any[] = branchIds.length
    ? await (Branch as any).findAll({ where: { id: { [Op.in]: branchIds } }, attributes: ["id", "companyId"] })
    : [];
  const companyIdByBranch = new Map<number, number | null>(
    branches.map((b: any) => [Number(b.id), b.companyId == null ? null : Number(b.companyId)])
  );
  users.forEach((u: any) => {
    if (u.branchId == null) return;
    add(Number(u.id), companyIdByBranch.get(Number(u.branchId)) ?? null);
  });
  allocated.forEach((r: any) => add(Number(r.userId), companyIdByBranch.get(Number(r.branchId)) ?? null));

  managerLinks.forEach((r: any) => add(Number(r.managerId), r.companyId));
  adminLinks.forEach((r: any) => add(Number(r.adminId), r.companyId));
  ownedOrAdminedCompanies.forEach((c: any) => {
    if (c.adminId != null) add(Number(c.adminId), c.id);
    if (c.userId != null) add(Number(c.userId), c.id);
  });

  // ── Fallback: inherit the company from whoever created them ──────────
  // branchId is the primary company signal for a employee, but it is
  // only reliably populated on accounts created after it started being
  // defaulted at registration — a large share of existing accounts still
  // have branchId = null and no junction row of their own, leaving their
  // company genuinely indeterminate above. Since every account is created
  // BY somebody who does have a resolvable company, walking one step up
  // the creator chain recovers it: an employee belongs to whatever company
  // their creator belongs to.
  //
  // Only applied when the creator resolves to EXACTLY ONE company. If the
  // creator is themselves multi-company (e.g. a manager assigned to two),
  // the employee's company is genuinely ambiguous from the data alone, so
  // we leave them indeterminate and keep failing open rather than guessing
  // and hiding a legitimate team member.
  const stillUnresolved = userIds.filter((id) => !map.has(id) || map.get(id)!.size === 0);
  if (stillUnresolved.length > 0) {
    const creatorRows: any[] = await (User as any).findAll({
      where: { id: { [Op.in]: stillUnresolved } },
      attributes: ["id"],
      include: [{ model: User, as: "creators", attributes: ["id"], through: { attributes: [] } }],
    });

    const creatorIdByUser = new Map<number, number>();
    creatorRows.forEach((row: any) => {
      const plain = row.get ? row.get({ plain: true }) : row;
      const creatorId = plain?.creators?.[0]?.id;
      if (creatorId != null) creatorIdByUser.set(Number(plain.id), Number(creatorId));
    });

    const creatorIds = Array.from(new Set(creatorIdByUser.values())).filter((id) => !visited.has(id));
    if (creatorIds.length > 0) {
      // Recurse so a chain of unresolved accounts (employee -> manager
      // -> admin) still terminates at the first ancestor that resolves.
      const creatorCompanies = await collectUserCompanyIds(creatorIds, visited, depth + 1);
      creatorIdByUser.forEach((creatorId, userId) => {
        const companies = creatorCompanies.get(creatorId);
        if (companies && companies.size === 1) {
          add(userId, Array.from(companies)[0]);
        }
      });
    }
  }

  return map;
};

// ── Co-admins share one team ─────────────────────────────────────────────
// A company can have several admins: the primary Company.adminId plus
// additional admins linked through the CompanyAdmin junction. "My team" is
// built from the creator chain, so an additional admin — who created nobody —
// used to see empty employee/leave/expense/client lists while the primary
// admin saw everything. For a caller who IS an admin of the company being
// acted in, the team is therefore the union of every company admin's
// creator tree (minus the caller). A company with a single admin resolves to
// exactly that admin's own tree, i.e. the previous result. Managers,



// employees and owners are never company admins, so they are unaffected.
const companyAdminRootsFor = async (userId: number, companyId: number): Promise<number[] | null> => {
  const [company, links]: [any, any[]] = await Promise.all([
    (Company as any).findByPk(companyId, { attributes: ["adminId"] }),
    (CompanyAdmin as any).findAll({ where: { companyId }, attributes: ["adminId"] }),
  ]);
  const roots = new Set<number>();
  if (company?.adminId) roots.add(Number(company.adminId));
  links.forEach((l: any) => roots.add(Number(l.adminId)));
  return roots.has(Number(userId)) ? Array.from(roots) : null;
};

const unionOfTrees = async (
  callerId: number,
  roots: number[],
  walk: (id: number) => Promise<number[]>
): Promise<number[]> => {
  const trees = await Promise.all(roots.map(walk));
  // Fellow admins are part of the shared team too, so records they own
  // directly (clients, quotations, …) are visible to every co-admin.
  const out = new Set<number>([...roots, ...trees.flat()]);
  out.delete(Number(callerId));
  return Array.from(out);
};

// The company-scoped counterpart to getAllChildUserIds: the caller's
// recursive team, minus anyone positively belonging to a different company.
// Passing a null/undefined companyId (no company context resolvable —
// e.g. super_admin) returns the unfiltered hierarchy, preserving the
// previous behavior exactly.
export async function getCompanyScopedChildUserIds(
  userId: number,
  companyId: number | null | undefined
): Promise<number[]> {
  const coAdmins = companyId == null ? null : await companyAdminRootsFor(userId, Number(companyId));
  const childIds = coAdmins && coAdmins.length > 1
    ? await unionOfTrees(userId, coAdmins, getAllChildUserIds)
    : await getAllChildUserIds(userId);
  if (companyId == null || childIds.length === 0) return childIds;

  const target = Number(companyId);
  const companyIdsByUser = await collectUserCompanyIds(childIds);

  return childIds.filter((id) => {
    const companies = companyIdsByUser.get(id);
    // Indeterminate membership (no branch, no junction row, owns nothing) —
    // keep, rather than silently hiding a legitimate team member.
    if (!companies || companies.size === 0) return true;
    return companies.has(target);
  });
}

// PERF fast-path used ONLY by admin.ts's getDashboardSummary/buildDashboardSummary.
// Deliberately a separate function rather than a change to
// getAllChildUserIds/getCompanyScopedChildUserIds above — those are called
// from ~14 other endpoints and are left untouched to avoid any risk of
// regressing them. This does the exact same job (recursive team walk,
// company-scoped) but fetches each hierarchy LEVEL in one batched query
// instead of the original's one-DB-round-trip-per-user recursion, which is
// what made getDashboardSummary take 4-5s for teams of any real size.
export async function getCompanyScopedChildUserIdsFast(
  userId: number,
  companyId: number | null | undefined
): Promise<number[]> {
  // Co-admins share one team — see companyAdminRootsFor above.
  const coAdmins = companyId == null ? null : await companyAdminRootsFor(userId, Number(companyId));
  const shared = !!coAdmins && coAdmins.length > 1;
  // Fellow admins are part of the shared team (see unionOfTrees).
  const result = new Set<number>(shared ? coAdmins! : []);
  let currentLevelIds: number[] = shared ? coAdmins! : [userId];

  while (currentLevelIds.length > 0) {
    const users = (await User.findAll({
      where: { id: { [Op.in]: currentLevelIds } },
      attributes: ["id"],
      include: [
        {
          model: User,
          as: "createdUsers",
          attributes: ["id"],
          through: { attributes: [] },
        },
      ],
    })) as UserWithChildren[];

    const nextLevelIds: number[] = [];
    for (const user of users) {
      for (const child of user.createdUsers ?? []) {
        if (!result.has(child.id)) {
          result.add(child.id);
          nextLevelIds.push(child.id);
        }
      }
    }

    currentLevelIds = nextLevelIds;
  }

  result.delete(Number(userId)); // a co-admin may sit in another admin's tree
  const childIds = Array.from(result);
  if (companyId == null || childIds.length === 0) return childIds;

  const target = Number(companyId);
  const companyIdsByUser = await collectUserCompanyIds(childIds);

  return childIds.filter((id) => {
    const companies = companyIdsByUser.get(id);
    if (!companies || companies.size === 0) return true;
    return companies.has(target);
  });
}

// Some listing endpoints (mobile category/quotation/invoice/report lists,
// an admin's meeting dashboard) intentionally show the WHOLE company's
// data, not just the caller's own subtree — e.g. every manager under the
// same admin is meant to see the same shared category list, and an admin's
// dashboard should reflect the whole company's activity. They used to
// resolve this via getAllSubordinateIds (app/middlewear/comman.ts): climb
// up to a single company root, then walk every descendant back down — with
// NO company filtering on the way down at all, so an admin/manager assigned
// to more than one company bled the OTHER company's data into whichever one
// they're currently acting in. Same root cause getAllChildUserIds had, just
// a separate, independently-written function that never got the same fix.
//
// This is that fix, generalized to "whole company" breadth instead of "just
// my own subtree" — and walked from EVERY admin the company actually has
// (the legacy single Company.adminId plus any additional admins via the
// CompanyAdmin junction — the same multi-admin support already relied on
// elsewhere, e.g. permission.ts's resolveRoleTargetUserIds), not just the
// primary one. A company's additional admins are often independently
// existing accounts assigned in later, not necessarily the primary admin's
// own creator-descendants — anchoring on only Company.adminId would still
// silently miss a second admin's own separately-created managers/
// employees, the same class of gap this function exists to close.
// Pluggable subtree resolver — defaults to the original per-user recursion so
// existing callers are unchanged; pass getCompanyScopedChildUserIdsFast to
// opt into the batched level-by-level walk (same result set, far fewer
// DB round trips).
type ChildIdResolver = (userId: number, companyId: number | null | undefined) => Promise<number[]>;

export async function getCompanyScopedOrgWideUserIds(
  callerId: number,
  callerCompanyId: number | null | undefined,
  resolveChildIds: ChildIdResolver = getCompanyScopedChildUserIds
): Promise<number[]> {
  if (callerCompanyId == null) {
    // No company context resolvable (e.g. super_admin with no active
    // company) — fall back to the caller's own tree, same as before.
    const own = await resolveChildIds(callerId, null);
    return [callerId, ...own];
  }

  const rootIds = new Set<number>();
  const [company, junctionAdmins] = await Promise.all([
    Company.findByPk(Number(callerCompanyId), { attributes: ["adminId"] }),
    (CompanyAdmin as any).findAll({
      where: { companyId: Number(callerCompanyId) },
      attributes: ["adminId"],
    }),
  ]);
  if (company?.adminId) rootIds.add(company.adminId);
  junctionAdmins.forEach((a: any) => rootIds.add(a.adminId));

  // No admin on record at all for this company — fall back to the caller's
  // own tree rather than returning nothing.
  if (rootIds.size === 0) rootIds.add(callerId);

  const idSets = await Promise.all(
    Array.from(rootIds).map((rootId) => resolveChildIds(rootId, callerCompanyId))
  );
  const merged = new Set<number>(rootIds);
  idSets.flat().forEach((id) => merged.add(id));
  return Array.from(merged);
}

// getCompanyScopedOrgWideUserIds above resolves against exactly ONE company
// (callerCompanyId — for everyone except "user" that's genuinely all they
// have). A "user" is a tenant root who can own MULTIPLE companies, but
// req.userData.companyId only ever reflects whichever one is currently
// "active" in their JWT (see tokenCheck.ts's resolveCompanyId) — so
// permission.ts's org-membership checks were rejecting a "user" managing an
// admin/manager/employee in any of their OTHER owned companies (e.g.
// immediately after creating a second company via the registration wizard,
// before ever calling switch-company). This is the fix: for role "user",
// union the org across every company they own instead of just the active
// one; every other role's behavior is unchanged.
export async function getOrgWideUserIdsForCaller(
  callerId: number,
  role: string,
  callerCompanyId: number | null | undefined,
  resolveChildIds: ChildIdResolver = getCompanyScopedChildUserIds
): Promise<number[]> {
  if (role !== "user") {
    return getCompanyScopedOrgWideUserIds(callerId, callerCompanyId ?? null, resolveChildIds);
  }

  const ownedCompanies = await Company.findAll({ where: { userId: callerId }, attributes: ["id"] });
  if (ownedCompanies.length === 0)
    return getCompanyScopedOrgWideUserIds(callerId, callerCompanyId ?? null, resolveChildIds);

  const idSets = await Promise.all(
    ownedCompanies.map((c: any) => getCompanyScopedOrgWideUserIds(callerId, c.id, resolveChildIds))
  );
  return Array.from(new Set(idSets.flat()));
}

// Returns the given user's immediate creator (one level up the createdBy
// chain) — e.g. a employee's direct manager, or a manager's direct
// admin. Used to route "task completed" / other escalation notifications
// to the right person without walking the whole chain. Returns null if the
// user has no creator (e.g. a tenant-root "user" or super_admin).
export async function getDirectCreator(userId: number): Promise<{ id: number; role: string } | null> {
  const user = (await User.findByPk(userId, {
    include: [
      {
        model: User,
        as: "creators",
        attributes: ["id", "role"],
        through: { attributes: [] },
      },
    ],
  })) as any;

  const plain = user?.get ? user.get({ plain: true }) : user;
  const creator = plain?.creators?.[0];
  return creator ? { id: creator.id, role: creator.role } : null;
}

// Resolves "the admin(s) responsible for this company" — the legacy single
// Company.adminId plus every additional admin via the CompanyAdmin junction
// (same multi-admin support getCompanyScopedOrgWideUserIds above relies
// on), so a company with more than one admin gets every one of them
// notified, not just the primary. Extracted from attendanceSecurity
// .service.ts (its original call site) so attendanceRegularization
// .service.ts can reuse the identical lookup instead of a second copy.
export const getCompanyAdminIds = async (companyId: number | null | undefined): Promise<number[]> => {
  if (companyId == null) return [];
  const ids = new Set<number>();
  const company = await (Company as any).findByPk(companyId, { attributes: ["id", "adminId"] });
  if (company?.adminId) ids.add(Number(company.adminId));
  const junctionAdmins = await (CompanyAdmin as any).findAll({
    where: { companyId },
    attributes: ["adminId"],
  });
  junctionAdmins.forEach((a: any) => ids.add(Number(a.adminId)));
  return Array.from(ids);
};

// Active managers above a user in the reporting chain (UserCreators),
// walking up through managers and stopping at an admin / owner. The people
// who approve that user's requests (leave, device change) along with the
// company admins (getCompanyAdminIds).
export const getManagersAbove = async (userId: number): Promise<number[]> => {
  const rows: any[] = await sequelize.query(
    `WITH RECURSIVE chain AS (
       SELECT uc.created_by_user_id AS up, 1 AS depth FROM "UserCreators" uc WHERE uc.user_id = :userId
       UNION ALL
       SELECT uc.created_by_user_id, c.depth + 1
         FROM chain c
         JOIN users u ON u.id = c.up AND u.role NOT IN ('admin', 'user', 'super_admin')
         JOIN "UserCreators" uc ON uc.user_id = c.up
        WHERE c.depth < 8
     )
     SELECT DISTINCT c.up AS id FROM chain c JOIN users u ON u.id = c.up WHERE u.role = 'manager' AND u.status = 'active'`,
    { replacements: { userId }, type: QueryTypes.SELECT }
  );
  return rows.map((r) => Number(r.id));
};
