import { Model, DataTypes, Sequelize } from "sequelize";

export class ChatParticipant extends Model {
  public id!: number;
  public chatRoomId!: number;
  public userId!: number;
  public role!: "member" | "admin";
  // When this member last read the room; drives per-member group unread counts.
  public lastReadAt!: Date | null;
  // Per-member group preferences.
  public isPinned!: boolean;
  public isMuted!: boolean;

  static initModel(sequelize: Sequelize) {
    ChatParticipant.init(
      {
        id: {
          type: DataTypes.INTEGER,
          primaryKey: true,
          autoIncrement: true,
        },
        chatRoomId: {
          type: DataTypes.INTEGER,
          allowNull: false,
        },
        userId: {
          type: DataTypes.INTEGER,
          allowNull: false,
        },
        role: {
          type: DataTypes.ENUM("member", "admin"),
          defaultValue: "member",
        },
        lastReadAt: {
          type: DataTypes.DATE,
          allowNull: true,
        },
        isPinned: {
          type: DataTypes.BOOLEAN,
          allowNull: false,
          defaultValue: false,
        },
        isMuted: {
          type: DataTypes.BOOLEAN,
          allowNull: false,
          defaultValue: false,
        },
      },
      {
        sequelize,
        tableName: "chat_participants",
        modelName: "ChatParticipant",
      }
    );
  }
}
