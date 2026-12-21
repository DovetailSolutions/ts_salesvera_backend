import { QueryTypes, Transaction } from "sequelize";
import { sequelize, MeetingUser } from "../../config/dbConnection";
import { ServiceError } from "../shared/serviceError";
import { resolveUserCompanyId } from "../shared/rootCompany";
import { resolveCompanyClientScope } from "../client/client.service";
import { sendNotification } from "../../config/notificationService";
import { NotificationType } from "../../app/model/Notification";
import { Lead, LeadHistory, OPEN_STATUSES } from "../lead/lead.models";
import { DigitalCard } from "./digitalCard.model";
import {
  SOCIAL_FIELDS, SOCIAL_LABELS, SocialField, VisitorContact, buildVCard, newCardCode, parseCardUpdate,
} from "./digitalCard.validation";

// ============================================================
// Digital business card (QR).
//
// Every user can have one card. The app shows it as a QR code that opens
// /card/<code> — a public page (no login) served by this backend, where the
// person who scanned it can:
//   • see the card owner's profile (name, photo, job title, company)
//   • save the contact (.vcf download)
//   • open the website (the card's own, else the company's)
//   • share their own contact → it becomes a client of the card owner and a
//     lead (status New, source "QR scan") owned by them, with a push
//     notification. A visitor who is already a client of the company is not
//     duplicated: the existing client is used, and if they already have an
//     open lead with this owner, the message is added to that lead.
// The code is random; regenerating it makes the old QR stop working.
// A card that is switched off, or whose owner is no longer active, shows a
// "not available" page.
// ============================================================

export interface Caller {
  userId: number;
  role: string;
  companyId: number | null;
}

const fullName = (u: any) =>
  [u?.firstName, u?.lastName].map((p) => String(p ?? "").trim()).filter(Boolean).join(" ") || "Salesvera user";

const uniqueCode = async (transaction?: Transaction): Promise<string> => {
  for (let i = 0; i < 5; i++) {
    const code = newCardCode();
    if (!(await DigitalCard.findOne({ where: { code }, attributes: ["id"], transaction }))) return code;
  }
  throw new ServiceError("Could not create a card code. Please try again.", 500);
};

/** The owner's details shown on the card (from users, employee extras and the company). */
const loadOwner = async (userId: number, companyId: number | null) => {
  const [user]: any[] = await sequelize.query(
    `SELECT u."id", u."firstName", u."lastName", u."email", u."phone", u."profile", u."status",
            ed."jobTitle" AS "profileJobTitle"
       FROM "users" u
       LEFT JOIN "employee_extra_details" ed ON ed."userId" = u."id"
      WHERE u."id" = :userId
      LIMIT 1`,
    { replacements: { userId }, type: QueryTypes.SELECT }
  );
  if (!user) return null;
  let company: any = null;
  if (companyId) {
    [company] = await sequelize.query(`SELECT "id", "companyName", "website" FROM "companies" WHERE "id" = :companyId`, {
      replacements: { companyId },
      type: QueryTypes.SELECT,
    });
  }
  return { user, company: company ?? null };
};

const socialsOf = (card: DigitalCard, companyWebsite: string | null) => {
  const links: { type: SocialField; label: string; url: string }[] = [];
  for (const f of SOCIAL_FIELDS) {
    const url = (card as any)[f] as string | null;
    if (url) links.push({ type: f, label: SOCIAL_LABELS[f], url });
  }
  // No personal website → the company's, if it has one.
  if (!card.website && companyWebsite) {
    const site = /^https?:\/\//i.test(companyWebsite) ? companyWebsite : `https://${companyWebsite}`;
    try {
      const u = new URL(site);
      if (["http:", "https:"].includes(u.protocol)) links.push({ type: "website", label: SOCIAL_LABELS.website, url: u.toString() });
    } catch {
      /* not a usable URL — leave it out */
    }
  }
  return links;
};

const cardUrl = (baseUrl: string, code: string) => `${baseUrl.replace(/\/+$/, "")}/card/${code}`;

const toOwnerView = async (card: DigitalCard, baseUrl: string) => {
  const owner = await loadOwner(card.userId, card.companyId);
  return {
    id: card.id,
    code: card.code,
    url: cardUrl(baseUrl, card.code),
    enabled: card.enabled,
    jobTitle: card.jobTitle,
    bio: card.bio,
    showPhone: card.showPhone,
    showEmail: card.showEmail,
    website: card.website,
    viewCount: card.viewCount,
    contactCount: card.contactCount,
    // What the public page shows today (job title falls back to the profile's).
    preview: owner && {
      name: fullName(owner.user),
      photo: owner.user.profile || null,
      jobTitle: card.jobTitle || owner.user.profileJobTitle || null,
      companyName: owner.company?.companyName ?? null,
      phone: card.showPhone ? owner.user.phone || null : null,
      email: card.showEmail ? owner.user.email || null : null,
      links: socialsOf(card, owner.company?.website ?? null),
    },
    updatedAt: card.updatedAt,
  };
};

/** The caller's card, created on first use. */
const getOrCreate = async (caller: Caller): Promise<DigitalCard> => {
  const existing = await DigitalCard.findOne({ where: { userId: caller.userId } });
  const companyId = caller.companyId || (await resolveUserCompanyId(caller.userId));
  if (existing) {
    // Follow the company the user is signed in to.
    if (companyId && existing.companyId !== companyId) await existing.update({ companyId });
    return existing;
  }
  return sequelize.transaction(async (transaction) => {
    await sequelize.query("SELECT pg_advisory_xact_lock(hashtext(:key))", { replacements: { key: `card:${caller.userId}` }, transaction });
    const again = await DigitalCard.findOne({ where: { userId: caller.userId }, transaction });
    if (again) return again;
    return DigitalCard.create({ userId: caller.userId, companyId, code: await uniqueCode(transaction) } as any, { transaction });
  });
};

export const getMyCard = async (caller: Caller, baseUrl: string) => toOwnerView(await getOrCreate(caller), baseUrl);

export const updateMyCard = async (caller: Caller, body: any, baseUrl: string) => {
  const changes = parseCardUpdate(body);
  const card = await getOrCreate(caller);
  await card.update(changes);
  return toOwnerView(card, baseUrl);
};

/** New code: the old QR code and link stop working. */
export const regenerateMyCode = async (caller: Caller, baseUrl: string) => {
  const card = await getOrCreate(caller);
  await card.update({ code: await uniqueCode() });
  return toOwnerView(card, baseUrl);
};

// ── Public ────────────────────────────────────────────────────────────────

export interface PublicCard {
  card: DigitalCard;
  name: string;
  firstName: string;
  lastName: string;
  photo: string | null;
  jobTitle: string | null;
  bio: string | null;
  companyName: string | null;
  phone: string | null;
  email: string | null;
  links: { type: SocialField; label: string; url: string }[];
}

/** The card behind a public code, or null when it doesn't exist / is off / its owner left. */
export const findPublicCard = async (code: string): Promise<PublicCard | null> => {
  const card = await DigitalCard.findOne({ where: { code } });
  if (!card || !card.enabled) return null;
  const owner = await loadOwner(card.userId, card.companyId);
  if (!owner || owner.user.status !== "active") return null;
  const u = owner.user;
  return {
    card,
    name: fullName(u),
    firstName: String(u.firstName ?? "").trim(),
    lastName: String(u.lastName ?? "").trim(),
    photo: u.profile || null,
    jobTitle: card.jobTitle || u.profileJobTitle || null,
    bio: card.bio,
    companyName: owner.company?.companyName ?? null,
    phone: card.showPhone && u.phone ? String(u.phone) : null,
    email: card.showEmail && u.email ? String(u.email) : null,
    links: socialsOf(card, owner.company?.website ?? null),
  };
};

export const countView = async (card: DigitalCard) => {
  await DigitalCard.increment("viewCount", { by: 1, where: { id: card.id } }).catch(() => undefined);
};

/** "9876543210" → "+919876543210" (India), so the saved contact dials from anywhere. */
const withCountryCode = (phone: string | null): string | null => {
  if (!phone) return null;
  const d = phone.replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  if (d.length === 10) return `+91${d}`;
  if (d.length === 12 && d.startsWith("91")) return `+${d}`;
  if (d.length === 11 && d.startsWith("0")) return `+91${d.slice(1)}`;
  return d;
};

export const vCardOf = (p: PublicCard, baseUrl: string) =>
  buildVCard({
    firstName: p.firstName || p.name,
    lastName: p.lastName,
    organization: p.companyName,
    title: p.jobTitle,
    phone: withCountryCode(p.phone),
    email: p.email,
    urls: p.links.map((l) => l.url),
    cardUrl: cardUrl(baseUrl, p.card.code),
  });

/**
 * A visitor shared their contact: client + lead for the card owner.
 * Returns what happened, for the thank-you page and tests.
 */
export const submitVisitorContact = async (p: PublicCard, contact: VisitorContact) => {
  const ownerId = p.card.userId;
  const companyId = p.card.companyId || (await resolveUserCompanyId(ownerId));
  if (!companyId) throw new ServiceError("This card can't receive contacts right now", 409);

  const scope = await resolveCompanyClientScope(companyId);
  scope.ownerIds.add(ownerId);
  const ownerIds = Array.from(scope.ownerIds);

  const note = [
    `Shared via digital card (QR scan).`,
    contact.companyName ? `Company: ${contact.companyName}` : null,
    contact.message ? `Message: ${contact.message}` : null,
  ].filter(Boolean).join("\n");

  const result = await sequelize.transaction(async (transaction) => {
    const keys = [
      ...(contact.email ? [`client:${companyId}:email:${contact.email}`] : []),
      ...(contact.mobile ? [`client:${companyId}:mobile:${contact.mobile}`] : []),
    ].sort();
    for (const key of keys) await sequelize.query("SELECT pg_advisory_xact_lock(hashtext(:key))", { replacements: { key }, transaction });

    // Already a client of this company? Use it (the card owner's own first) — never overwrite its details.
    const matches: string[] = [];
    if (contact.email) matches.push(`LOWER(TRIM("email")) = :email`);
    if (contact.mobile) matches.push(`RIGHT(REGEXP_REPLACE(COALESCE("mobile", ''), '[^0-9]', '', 'g'), 10) = :mobile`);
    const [existing]: any[] = await sequelize.query(
      `SELECT "id", "name", "companyName" FROM "meeting_users"
        WHERE "user_id" IN (:ownerIds) AND (${matches.join(" OR ")})
        ORDER BY ("user_id" = :ownerId) DESC, "id" DESC
        LIMIT 1`,
      { replacements: { ownerIds, ownerId, email: contact.email, mobile: contact.mobile }, type: QueryTypes.SELECT, transaction }
    );

    let customerId: number;
    let customerName: string;
    let newClient = false;
    if (existing) {
      customerId = Number(existing.id);
      customerName = String(existing.companyName || existing.name || contact.name);
    } else {
      const created: any = await MeetingUser.create(
        {
          name: contact.name,
          email: contact.email,
          mobile: contact.mobile,
          countryCode: "+91",
          userId: ownerId,
          companyName: contact.companyName || contact.name,
          customerType: "new",
          country: "India",
          status: "draft",
        } as any,
        { transaction }
      );
      customerId = Number(created.id);
      customerName = contact.companyName || contact.name;
      newClient = true;
    }

    await sequelize.query("SELECT pg_advisory_xact_lock(hashtext(:key))", {
      replacements: { key: `lead:${companyId}:${customerId}:${ownerId}` },
      transaction,
    });
    const open = await Lead.findOne({
      where: { companyId, customerId, ownerId, status: OPEN_STATUSES },
      order: [["id", "DESC"]],
      transaction,
    });

    let leadId: number;
    let newLead = false;
    if (open) {
      leadId = open.id;
      await LeadHistory.create(
        {
          leadId, companyId, event: "UPDATED", oldValue: null, newValue: null, changedBy: null,
          meta: { via: "qr_scan", note }, changedAt: new Date(),
        } as any,
        { transaction }
      );
      // Back to the top of "recently updated" lists.
      await sequelize.query(`UPDATE "leads" SET "updatedAt" = NOW() WHERE "id" = :leadId`, { replacements: { leadId }, transaction });
    } else {
      const lead = await Lead.create(
        { companyId, ownerId, customerId, createdBy: null, source: "qr_scan", notes: note, status: "new" } as any,
        { transaction }
      );
      leadId = lead.id;
      newLead = true;
      await LeadHistory.create(
        {
          leadId, companyId, event: "CREATED", oldValue: null, newValue: "new", changedBy: null,
          meta: { ownerId, source: "qr_scan", productCount: 0, via: "digital_card", newClient }, changedAt: new Date(),
        } as any,
        { transaction }
      );
    }
    await DigitalCard.increment("contactCount", { by: 1, where: { id: p.card.id }, transaction });
    return { leadId, customerId, customerName, newLead, newClient };
  });

  try {
    await sendNotification({
      receiverId: ownerId,
      senderId: null,
      type: NotificationType.LEAD,
      title: result.newLead ? "New Lead From Your QR Card" : "Contact Shared Again",
      body: result.newLead
        ? `${contact.name} scanned your QR code and shared their contact.`
        : `${contact.name} shared their contact again from your QR code — added to their open lead.`,
      data: {
        leadId: String(result.leadId),
        event: "lead_assigned",
        customerName: result.customerName,
        newOwnerId: String(ownerId),
        source: "qr_scan",
        at: new Date().toISOString(),
      },
    });
  } catch (e: any) {
    console.error("digital card: notify failed:", e?.message || e);
  }
  return result;
};
