import { DataTypes, Model } from "sequelize";
import { sequelize } from "../../config/dbConnection";

// Table created by migration 0075_digital_cards. One card per user.
export class DigitalCard extends Model {
  public id!: number;
  public userId!: number;
  public companyId!: number | null;
  public code!: string;
  public enabled!: boolean;
  public jobTitle!: string | null;
  public bio!: string | null;
  public showPhone!: boolean;
  public showEmail!: boolean;
  public website!: string | null;
  public viewCount!: number;
  public contactCount!: number;
  public readonly createdAt!: Date;
  public readonly updatedAt!: Date;
}

DigitalCard.init(
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    userId: { type: DataTypes.INTEGER, allowNull: false, unique: true },
    companyId: { type: DataTypes.INTEGER, allowNull: true },
    code: { type: DataTypes.STRING(24), allowNull: false, unique: true },
    enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    jobTitle: { type: DataTypes.STRING(100), allowNull: true },
    bio: { type: DataTypes.STRING(300), allowNull: true },
    showPhone: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    showEmail: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    website: { type: DataTypes.STRING(255), allowNull: true },
    viewCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    contactCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  },
  { sequelize, tableName: "digital_cards", modelName: "DigitalCard", timestamps: true }
);
