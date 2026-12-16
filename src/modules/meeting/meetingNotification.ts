import { MeetingUser, User } from "../../config/dbConnection";
import { NotificationType } from "../../app/model/Notification";
import { sendNotification } from "../../config/notificationService";
import { getISTDateString, formatISTTime } from "../shared/dateUtils";

// Tells an employee that a client meeting has been scheduled (or
// rescheduled) for them — by a manager/admin, or by themselves. Goes through the shared sendNotification pipeline
// (bell row + Socket.IO + Firebase push, honouring the receiver's "meetings"
// mute preference). Never throws: a failed notification must not fail the
// scheduling request that triggered it, so callers fire it without awaiting.
export const notifyMeetingScheduled = async (opts: {
  meetingId: number;
  employeeId: number;
  schedulerId: number;
  meetingUserId: number | null | undefined;
  scheduledTime: Date | string;
  rescheduled?: boolean;
}): Promise<void> => {
  try {
    const employeeId = Number(opts.employeeId);
    const schedulerId = Number(opts.schedulerId);
    if (!employeeId) return;
    // An employee scheduling their own meeting still gets the reminder; it
    // just isn't attributed "by <name>".
    const selfScheduled = employeeId === schedulerId;

    const when = new Date(opts.scheduledTime);
    if (isNaN(when.getTime())) return;

    const [client, scheduler]: any[] = await Promise.all([
      opts.meetingUserId
        ? MeetingUser.findByPk(opts.meetingUserId, { attributes: ["name", "companyName"] as any })
        : null,
      selfScheduled ? null : User.findByPk(schedulerId, { attributes: ["firstName", "lastName"] }),
    ]);

    const clientName = client?.companyName || client?.name || "a client";
    const schedulerName = [scheduler?.firstName, scheduler?.lastName].filter(Boolean).join(" ").trim();
    const whenText = `${getISTDateString(when)} at ${formatISTTime(when)}`;

    const title = opts.rescheduled ? "Meeting rescheduled" : "Meeting scheduled";
    const body = opts.rescheduled
      ? `Your meeting with ${clientName} has been rescheduled to ${whenText}.`
      : `Your meeting has been scheduled with ${clientName} on ${whenText}` +
        (schedulerName ? ` by ${schedulerName}.` : ".");

    await sendNotification({
      receiverId: employeeId,
      // null for a self-scheduled meeting so it shows as a system reminder,
      // not as something the employee sent themselves.
      senderId: selfScheduled ? null : schedulerId,
      type: NotificationType.MEETING,
      title,
      body,
      data: {
        meetingId: opts.meetingId,
        meetingUserId: opts.meetingUserId ?? "",
        scheduledTime: when.toISOString(),
      },
    });
  } catch (err) {
    console.error("⚠️ notifyMeetingScheduled failed:", err);
  }
};
