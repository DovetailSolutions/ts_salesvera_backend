import { Sequelize, DataTypes, Model } from "sequelize";

export class MeetingImage extends Model {
  public id!: number;
  public meetingId!: number;
  public meetingUserId!: number;
  public image!: string;
  // 'in'  = attached when the meeting was created (meeting-in)
  // 'out' = attached when the employee ended the meeting (meeting-out)
  public stage!: "in" | "out";
}

export const MeetingImageModel = (sequelize: Sequelize) => {
  MeetingImage.init(
    {
      id: {
        type: DataTypes.INTEGER.UNSIGNED,
        autoIncrement: true,
        primaryKey: true,
      },

      meetingId: {
        type: DataTypes.INTEGER.UNSIGNED,
        allowNull: false,
      },

      meetingUserId: {
        type: DataTypes.INTEGER.UNSIGNED,
        allowNull: true,
        field: "meeting_user_id",
      },


      image: {
        type: DataTypes.STRING,
      },

      stage: {
        type: DataTypes.STRING(10),
        allowNull: false,
        defaultValue: "in",
      },
    },
    {
      sequelize,
      tableName: "meeting_images",
      timestamps: false,
    }
  );

  return MeetingImage;
};