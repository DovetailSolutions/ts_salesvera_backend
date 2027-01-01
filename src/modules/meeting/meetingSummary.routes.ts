import { Router, Request, Response, NextFunction } from "express";
import { JwtPayload } from "jsonwebtoken";
import multer from "multer";
import { tokenCheck } from "../../config/jwtVerify";
import { badRequest, createSuccess } from "../../app/middlewear/errorMessage";
import { handleServiceError } from "../shared/handleServiceError";
import { requireTrustedDevice } from "../attendanceSecurity/deviceGate";
import { ServiceError } from "../shared/serviceError";
import { Meeting, MeetingCompany } from "../../config/dbConnection";
import { resolveTeamScope } from "./meeting.service";
import { audioExtensionFor, hasSummaryInput, MeetingContext } from "./meetingSummary.rules";
import { transcribeAudio, summarizeToRemarks, MeetingSummary } from "./meetingSummary.service";

// ============================================================
// POST /api/meetings/:id/summarize    multipart field "audio" (optional)
// POST /admin/meetings/:id/summarize
//
// AI Meeting Summary: the salesperson records the meeting conversation (or a
// voice recap) and/or types rough notes; this transcribes the audio and
// summarizes everything into clean CRM remarks the app drops into the Remarks
// field before "End Meeting". Follows the saleOrderScan.routes.ts pattern
// (tokenCheck + requireTrustedDevice, multer.memoryStorage, nothing stored).
// ============================================================

const MAX_MB = 25;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
}).single("audio");

const handleUpload = (req: Request, res: Response, next: NextFunction): void => {
  upload(req, res, (err: any) => {
    if (err?.code === "LIMIT_FILE_SIZE") return badRequest(res, `The recording is too large — the maximum is ${MAX_MB} MB.`);
    if (err) return badRequest(res, 'Attach a single recording in the "audio" field.');
    next();
  });
};

// Mobile (/api) only — a new device is blocked until an admin approves it.
const meetingDevice = requireTrustedDevice("summarize meetings");

const strField = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
};

const router = Router();

const summarizeHandler = async (req: Request, res: Response) => {
  try {
    const userData = req.userData as JwtPayload;
    const callerId = Number(userData?.userId);
    const role = String((userData as any)?.role || "");

    const meetingId = Number(req.params.id);
    if (!Number.isInteger(meetingId) || meetingId <= 0) {
      return badRequest(res, "A valid meeting id is required.");
    }

    const meeting: any = await Meeting.findByPk(meetingId);
    if (!meeting) throw new ServiceError("Meeting not found.");

    // The rep whose meeting it is, or someone above them in the same company —
    // the same team scope rescheduleMeeting uses.
    if (Number(meeting.userId) !== callerId && role !== "super_admin") {
      const companyId = (userData as any)?.companyId ? Number((userData as any).companyId) : null;
      const teamScope = await resolveTeamScope(callerId, companyId);
      if (!teamScope.includes(Number(meeting.userId))) {
        throw new ServiceError("You can only summarize your own or your team's meetings.", 403);
      }
    }

    const notes = strField(req.body?.notes);
    const hasAudio = !!req.file;
    if (!hasSummaryInput({ hasAudio, notes })) {
      return badRequest(res, "Record the meeting or add some notes to summarize.");
    }

    // Meeting context: whatever the app sends overrides, otherwise filled from
    // the meeting's client company (meeting.companyId is the MeetingCompany FK)
    // and the meeting's purpose — best-effort, never fatal.
    const body = req.body || {};
    const context: MeetingContext = {
      companyName: strField(body.companyName),
      personName: strField(body.personName),
      customerType: strField(body.customerType),
      meetingPurpose: strField(body.meetingPurpose),
    };
    if (!context.companyName || !context.personName || !context.customerType) {
      try {
        const company: any = meeting.companyId ? await MeetingCompany.findByPk(meeting.companyId) : null;
        if (company) {
          context.companyName ??= company.companyName ?? null;
          context.personName ??= company.personName ?? null;
          context.customerType ??= company.customerType ?? null;
        }
      } catch {
        /* context is best-effort */
      }
    }
    context.meetingPurpose ??= meeting.meetingPurpose ?? null;

    // Step 1: transcribe the audio (if any).
    let transcript: string | null = null;
    if (hasAudio && req.file) {
      const ext = audioExtensionFor(req.file.mimetype, req.file.originalname);
      if (!ext) {
        return badRequest(res, "Upload an M4A, MP3, WAV or WEBM recording.");
      }
      transcript = await transcribeAudio(req.file.buffer, ext);
    }

    // Step 2: summarize transcript + notes into CRM remarks.
    const summary: MeetingSummary = await summarizeToRemarks({ transcript, notes, context });

    createSuccess(res, "Meeting summary generated", summary);
  } catch (error) {
    handleServiceError(res, error);
  }
};

router.post("/meetings/:id/summarize", tokenCheck, meetingDevice, handleUpload, summarizeHandler);

export default router;
