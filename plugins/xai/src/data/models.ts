// Image and other non-chat IDs declared by the SDK's model catalog.
export const imageModels = new Set(["grok-imagine-image", "grok-imagine-image-2.0"]);
// https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech
export const VOICE_AGENT = "grok-voice-3.0";
export const unsupportedModels = new Set([
  VOICE_AGENT,
  "grok-imagine-video",
  "grok-imagine-video-1.5",
  "grok-imagine-video-1.5-lite",
  "grok-voice-transcribe-2.0",
  "grok-voice-latest",
]);
