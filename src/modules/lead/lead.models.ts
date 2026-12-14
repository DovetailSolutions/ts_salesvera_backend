import { DataTypes, Model } from "sequelize";
import { sequelize } from "../../config/dbConnection";

// ============================================================
// Leads (Basic CRM) — tables created by migration 0063_leads_module.
//   leads          one potential sale: a client (meeting_users), an owner,
//                  a status and an optional follow-up date
//   lead_products  inventory items (sub_categories) the client is interested
//                  in, with quantities — never touches stock
//   lead_history   append-only: created / status changes / moves / edits
// No associations are declared on the shared models (User, MeetingUser…):
// reads join them in SQL (lead.service.ts) so nothing else changes.
// ============================================================

import { LeadEvent, LeadSource, LeadStatus } from "./lead.constants";
export * from "./lead.constants";

export class Lead extends Model {
  public id!: number;
  public companyId!: number;
  public ownerId!: number;
  public customerId!: number;
  public createdBy!: number | null;
  public source!: LeadSource | null;
  public notes!: string | null;
  public nextFollowUpDate!: string | null;
  public status!: LeadStatus;
  public salesOrderId!: number | null;
  public wonAt!: Date | null;
  public requestKey!: string | null;
  public readonly createdAt!: Date;
  public readonly updatedAt!: Date;
}

Lead.init(
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    companyId: { type: DataTypes.INTEGER, allowNull: false },
    ownerId: { type: DataTypes.INTEGER, allowNull: false },
    customerId: { type: DataTypes.INTEGER, allowNull: false },
    createdBy: { type: DataTypes.INTEGER, allowNull: true },
    source: { type: DataTypes.STRING(20), allowNull: true },
    notes: { type: DataTypes.TEXT, allowNull: true },
    nextFollowUpDate: { type: DataTypes.DATEONLY, allowNull: true },
    status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "new" },
    salesOrderId: { type: DataTypes.INTEGER, allowNull: true },
    wonAt: { type: DataTypes.DATE, allowNull: true },
    requestKey: { type: DataTypes.STRING(64), allowNull: true },
  },
  { sequelize, tableName: "leads", modelName: "Lead", timestamps: true }
);

export class LeadProduct extends Model {
  public id!: number;
  public leadId!: number;
  public productId!: number | null;
  public productName!: string;
  public quantity!: string;
}

LeadProduct.init(
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    leadId: { type: DataTypes.INTEGER, allowNull: false },
    productId: { type: DataTypes.INTEGER, allowNull: true },
    productName: { type: DataTypes.STRING(255), allowNull: false },
    quantity: { type: DataTypes.DECIMAL(14, 3), allowNull: false },
  },
  { sequelize, tableName: "lead_products", modelName: "LeadProduct", timestamps: true }
);

export class LeadHistory extends Model {
  public id!: number;
  public leadId!: number;
  public companyId!: number;
  public event!: LeadEvent;
  public oldValue!: string | null;
  public newValue!: string | null;
  public changedBy!: number | null;
  public meta!: Record<string, any> | null;
  public changedAt!: Date;
}

LeadHistory.init(
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    leadId: { type: DataTypes.INTEGER, allowNull: false },
    companyId: { type: DataTypes.INTEGER, allowNull: false },
    event: { type: DataTypes.STRING(20), allowNull: false },
    oldValue: { type: DataTypes.STRING(255), allowNull: true },
    newValue: { type: DataTypes.STRING(255), allowNull: true },
    changedBy: { type: DataTypes.INTEGER, allowNull: true },
    meta: { type: DataTypes.JSONB, allowNull: true },
    changedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  },
  { sequelize, tableName: "lead_history", modelName: "LeadHistory", timestamps: false }
);
