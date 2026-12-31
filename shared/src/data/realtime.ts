// OpenAI's duplex audio families and dated snapshots; never infer call
// support from a word like "audio", "live", "whisper" or "realtime" alone.
// https://developers.openai.com/api/docs/guides/realtime-conversations/
export function openAIRealtime(id: string): boolean {
  return /^gpt-realtime(?:-(?:1\.5|2|2\.1))?(?:-mini)?(?:-\d{4}-\d\d-\d\d)?$/.test(id);
}

// Input transcription is a side channel for the transcript and tools. The
// realtime model consumes microphone PCM directly with server-side VAD.
// https://developers.openai.com/api/docs/guides/realtime-transcription/
export const INPUT_TRANSCRIPT = "gpt-transcribe";
export const AZURE_TRANSCRIPT = "whisper-1";
