import { Model, DataTypes, Sequelize } from "sequelize";

export class Message extends Model {
  public id!: number;
  public chatRoomId!: number;
  public senderId!: number;
  public message!: string | null;
  public mediaUrl!: string | null;
  public mediaType!: string | null;
  public fileName!: string | null;
  public replyTo!: number | null;
  public isForwarded!: boolean;
  public status!: "seen" |"unseen"
  // When the sender last edited the text; null if never edited.
  public editedAt!: Date | null;
 

  static initModel(sequelize: Sequelize) {
    Message.init(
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
        senderId: {
          type: DataTypes.INTEGER,
          allowNull: false,
        },
        message: {
          type: DataTypes.TEXT,
          allowNull: true,
        },
        mediaUrl: {
          type: DataTypes.STRING,
          allowNull: true,
        },
        mediaType: {
          type: DataTypes.STRING,
          allowNull: true,
        },
        fileName: {
          type: DataTypes.STRING,
          allowNull: true,
        },
        replyTo: {
          type: DataTypes.INTEGER,
          allowNull: true,
        },
        // WhatsApp-style "Forwarded" label (migration 0071).
        isForwarded: {
          type: DataTypes.BOOLEAN,
          allowNull: false,
          defaultValue: false,
        },
         status: {
          type: DataTypes.ENUM("seen", "unseen"),
          defaultValue:"unseen",
        },
        editedAt: {
          type: DataTypes.DATE,
          allowNull: true,
        },
      },
      {
        sequelize,
        tableName: "messages",
        modelName: "Message",
      }
    );
  }
}
