import { Sequelize, DataTypes, Model } from "sequelize";
import { lowercaseEmail } from "./emailCase";

export class MeetingUser extends Model {
  public id!: number;
  public name!: string;
  public email?: string;
  public mobile!: string;
  // Dialling code for `mobile` (which holds the 10-digit national number).
  public countryCode!: string;
  public companyId!: number;
  public userId!: number;
  public customerType!: string;
  public state!: string;
  public city!: string;
  public pincode!: string;
  public country!: string;
  public address!: string;
  public gstNumber!: string;
  public companyName!: string;
  public panNumber!: string;
  public tallyGuid?: string;
  public status!: "draft" | "sent" | "accepted" | "rejected" |"imported";
  // public companyId!: number;
  public role!: "admin" | "manager" | "employee";
  // public pincode!: string;
}

export const UserModel = (sequelize: Sequelize) => {
  MeetingUser.init(
    {
      id: {
        type: DataTypes.INTEGER.UNSIGNED,
        autoIncrement: true,
        primaryKey: true,
      },

      name: {
        type: DataTypes.STRING,
        allowNull: false,
      },

      email: {
        type: DataTypes.STRING,
        allowNull: true,
        set: lowercaseEmail("email"),
      },

      mobile: {
        type: DataTypes.STRING,
        allowNull: true,
      },

      // Only India (+91) for now — see client.service.ts.
      countryCode: {
        type: DataTypes.STRING(8),
        allowNull: true,
        defaultValue: "+91",
        field: "country_code",
      },

      userId: {
        type: DataTypes.INTEGER,
        allowNull: true,
        field: "user_id",
      },


      customerType: {
        type: DataTypes.STRING,
        defaultValue: "new",
        field: "customer_type",
      },
      state: DataTypes.STRING,
      city: DataTypes.STRING,
      pincode: DataTypes.STRING,
      country: DataTypes.STRING,

      address: DataTypes.TEXT,
      gstNumber: DataTypes.STRING,
      companyName: DataTypes.STRING,
      panNumber: DataTypes.STRING,
      tallyGuid: {
        type: DataTypes.STRING,
        allowNull: true,
        field: "tally_guid",
      },
      status: {
          type: DataTypes.ENUM("draft", "sent", "accepted","imported", "rejected"),
          defaultValue: "draft",
        },
    },
    {
      sequelize,
      tableName: "meeting_users",
      timestamps: true,
    }
  );

  return MeetingUser;
};