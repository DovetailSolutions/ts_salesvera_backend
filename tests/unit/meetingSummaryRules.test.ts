import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_AUDIO_EXTENSIONS,
  audioExtensionFor,
  transcriptionFilename,
  hasSummaryInput,
  buildSummaryPrompt,
  stripMarkdownEmphasis,
  MEETING_SENTIMENTS,
} from "../../src/modules/meeting/meetingSummary.rules";

test("audio extension: from common MIME types", () => {
  assert.equal(audioExtensionFor("audio/mp4"), "m4a");
  assert.equal(audioExtensionFor("audio/x-m4a"), "m4a");
  assert.equal(audioExtensionFor("audio/aac"), "m4a");
  assert.equal(audioExtensionFor("audio/mpeg"), "mp3");
  assert.equal(audioExtensionFor("audio/wav"), "wav");
  assert.equal(audioExtensionFor("audio/webm"), "webm");
});

test("audio extension: MIME is case-insensitive and ignores parameters", () => {
  assert.equal(audioExtensionFor("AUDIO/MP4"), "m4a");
  assert.equal(audioExtensionFor("audio/webm;codecs=opus"), "webm");
});

test("audio extension: falls back to the file name", () => {
  assert.equal(audioExtensionFor("application/octet-stream", "recap.m4a"), "m4a");
  assert.equal(audioExtensionFor(undefined, "voice.WAV"), "wav");
  assert.equal(audioExtensionFor("", "note.mp3"), "mp3");
});

test("audio extension: null for unsupported input", () => {
  assert.equal(audioExtensionFor("image/png", "order.png"), null);
  assert.equal(audioExtensionFor(undefined, undefined), null);
  assert.equal(audioExtensionFor("audio/ogg", "clip.ogg"), null);
});

test("transcription filename carries the extension OpenAI sniffs on", () => {
  assert.equal(transcriptionFilename("m4a"), "meeting-audio.m4a");
  for (const ext of ALLOWED_AUDIO_EXTENSIONS) {
    assert.ok(transcriptionFilename(ext).endsWith(`.${ext}`));
  }
});

test("hasSummaryInput: audio alone, notes alone, or neither", () => {
  assert.equal(hasSummaryInput({ hasAudio: true }), true);
  assert.equal(hasSummaryInput({ hasAudio: false, notes: "met the client" }), true);
  assert.equal(hasSummaryInput({ hasAudio: true, notes: "met the client" }), true);
  assert.equal(hasSummaryInput({ hasAudio: false }), false);
  assert.equal(hasSummaryInput({ hasAudio: false, notes: "" }), false);
  assert.equal(hasSummaryInput({ hasAudio: false, notes: "   " }), false);
  assert.equal(hasSummaryInput({ hasAudio: false, notes: null }), false);
});

test("buildSummaryPrompt: fills context and keeps the facts-only rules", () => {
  const prompt = buildSummaryPrompt({
    companyName: "Acme Steel",
    personName: "Rajesh",
    customerType: "existing",
    meetingPurpose: "demo",
  });
  assert.match(prompt, /Company: Acme Steel/);
  assert.match(prompt, /Contact Person: Rajesh/);
  assert.match(prompt, /Customer Type: existing/);
  assert.match(prompt, /Purpose: demo/);
  // Core guardrails must survive edits.
  assert.match(prompt, /Only state facts explicitly mentioned/);
  assert.match(prompt, /English, Hindi, Hinglish/);
  assert.match(prompt, /under 180 words/);
  assert.match(prompt, /formattedRemarks/);
});

test("buildSummaryPrompt: missing context shows a placeholder, never 'undefined'", () => {
  const prompt = buildSummaryPrompt({});
  assert.match(prompt, /Company: Not provided/);
  assert.match(prompt, /Contact Person: Not provided/);
  assert.doesNotMatch(prompt, /undefined/);
  assert.doesNotMatch(prompt, /null/);
});

test("stripMarkdownEmphasis: removes bold/italic asterisks for a TextFormField", () => {
  assert.equal(stripMarkdownEmphasis("Summary: **great** meeting"), "Summary: great meeting");
  assert.equal(stripMarkdownEmphasis("- *urgent* follow-up"), "- urgent follow-up");
  assert.equal(stripMarkdownEmphasis("no markdown here"), "no markdown here");
  assert.equal(stripMarkdownEmphasis("* first\n* second"), "- first\n- second");
  assert.equal(stripMarkdownEmphasis("**Summary:** ok"), "Summary: ok");
});

test("stripMarkdownEmphasis: never alters dimensions or quantities", () => {
  assert.equal(stripMarkdownEmphasis("sheets 10*20 mm, 5*10 kg bags"), "sheets 10*20 mm, 5*10 kg bags");
});

test("sentiment enum is the documented set", () => {
  assert.deepEqual([...MEETING_SENTIMENTS], ["positive", "neutral", "hesitant", "not_interested"]);
});
