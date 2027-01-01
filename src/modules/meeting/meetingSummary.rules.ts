// ============================================================
// Pure rules for POST /(admin|api)/meetings/:id/summarize (no DB, no network)
// — unit-tested in tests/unit/meetingSummaryRules.test.ts.
//
// Keeps the testable decisions of the AI Meeting Summary feature (which audio
// types we accept, the file extension OpenAI needs, whether there is anything
// to summarize, and the exact summarization prompt) out of the service layer,
// mirroring meetingStatus.rules.ts / servicePeriod.rules.ts.
// ============================================================

/** Audio container extensions OpenAI's transcription endpoint accepts here. */
export const ALLOWED_AUDIO_EXTENSIONS = ["m4a", "mp3", "wav", "webm"] as const;
export type AudioExtension = (typeof ALLOWED_AUDIO_EXTENSIONS)[number];

// The mobile app records AAC in an .m4a (audio/mp4) container; the other
// types are here so a voice recap recorded on another platform still works.
const MIME_TO_EXTENSION: Record<string, AudioExtension> = {
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/mp4": "m4a",
  "audio/aac": "m4a",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/webm": "webm",
  "video/webm": "webm",
};

const extFromName = (filename?: string | null): AudioExtension | null => {
  const ext = (filename || "").toLowerCase().split(".").pop() || "";
  return (ALLOWED_AUDIO_EXTENSIONS as readonly string[]).includes(ext)
    ? (ext as AudioExtension)
    : null;
};

/**
 * The container extension OpenAI should treat the upload as — from the MIME
 * type, falling back to the file name's extension. Returns null when neither
 * identifies a supported audio type, so the route can reject it cleanly.
 */
export const audioExtensionFor = (
  mimeType?: string | null,
  filename?: string | null
): AudioExtension | null => {
  const mime = (mimeType || "").toLowerCase().trim().split(";")[0];
  return MIME_TO_EXTENSION[mime] ?? extFromName(filename);
};

/** A transcription filename with the right extension (OpenAI sniffs on it). */
export const transcriptionFilename = (ext: AudioExtension): string => `meeting-audio.${ext}`;

/**
 * Whether there is anything to summarize: an audio recording, or non-empty
 * typed notes. Both inputs are optional on their own, but at least one is
 * required.
 */
export const hasSummaryInput = (input: { hasAudio: boolean; notes?: string | null }): boolean =>
  input.hasAudio || (typeof input.notes === "string" && input.notes.trim().length > 0);

export const MEETING_SENTIMENTS = ["positive", "neutral", "hesitant", "not_interested"] as const;
export type MeetingSentiment = (typeof MEETING_SENTIMENTS)[number];

export type MeetingContext = {
  companyName?: string | null;
  personName?: string | null;
  customerType?: string | null;
  meetingPurpose?: string | null;
};

const shown = (v?: string | null): string => {
  const t = (v ?? "").toString().trim();
  return t.length ? t : "Not provided";
};

/**
 * The AI summarization prompt, with the meeting context filled in. Kept here
 * (not inline in the service) so a test can assert the facts-only / plain-text
 * / section rules survive any future edit.
 */
export const buildSummaryPrompt = (context: MeetingContext = {}): string =>
  `You are an AI sales assistant inside a B2B field-sales CRM app (SalesVera).
Summarize this sales meeting conversation into clear, concise CRM remarks.

Meeting context:
- Company: ${shown(context.companyName)}
- Contact Person: ${shown(context.personName)}
- Customer Type: ${shown(context.customerType)}
- Purpose: ${shown(context.meetingPurpose)}

Rules:
- Only state facts explicitly mentioned in the transcript or notes. Never invent prices, quantities, dates, or commitments.
- Handle multilingual / code-mixed speech (English, Hindi, Hinglish) and output clean, professional English.
- Ignore small talk and filler words.
- Keep \`formattedRemarks\` under 180 words using plain text headings and \`-\` bullet points (no markdown bold/asterisks like **text** since it goes into a mobile TextFormField).
- Omit any section that has no relevant info.

Format for \`formattedRemarks\`:
Summary: <1-2 lines on meeting outcome>

Key Discussion:
- <products, quantities, pricing, or requirements discussed>

Objections / Concerns:
- <any blockers or competitor mentions>

Next Steps:
- <follow-up actions and dates if mentioned>`;

/**
 * Removes markdown bold/italic/bullet asterisks the model may still emit. An
 * asterisk between values ("10*20 mm") is a dimension or quantity and is kept.
 */
export const stripMarkdownEmphasis = (text: string): string =>
  text
    .replace(/\*\*(\S(?:[^\n]*?\S)?)\*\*/g, "$1")
    .replace(/^(\s*)\*\s+/gm, "$1- ")
    .replace(/(^|[\s(])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?=$|[\s).,;:!?])/gm, "$1$2");
