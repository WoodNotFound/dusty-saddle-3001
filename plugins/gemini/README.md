Use Google's models in Athena with your own Gemini API key.

### Getting started

1. Sign in to Google AI Studio and [create an API key](https://aistudio.google.com/apikey). There is a free tier for some models; for more, set up billing and buy credits.
2. Install the plugin and enter the key in its settings.
3. On the Models page, choose Gemini models for the jobs you want. Speech recognition and speech synthesis are there too. Voices are chosen on the Voice page.

### Where you can use it

- Conversation
- Looking at pictures
- Making pictures
- Memory and search (embeddings)
- Dictation and walkie-talkie
- Reading replies aloud
- Making podcasts

The voices are those Google offers, and the ones made with your key's project. Gemini makes podcasts, but Athena does not offer it for putting them into words: Google tells speakers apart only in recordings of up to 15 minutes.

Some jobs, such as making pictures, may need the paid tier.

### Live calls

Choose a Gemini Live model available to this key. Select it under Models → Live calls for the next call. The service receives microphone audio, language and voice preferences, relevant recent messages, names, task context and tool results. The service bills your account. Choose the voice for calls under Settings → Voice. To let you listen to one, Athena holds a short call with the model, which the service bills too. Gemini Live 1 and Gemini 4 Live offer Google's whole library of voices, the other models 30.

Google may end a connection during a longer call, and Athena then goes on in a new one. To make that possible, Google keeps the conversation of every call, with its audio, [for up to 24 hours](https://ai.google.dev/gemini-api/docs/zdr). Athena finishes a request it is still working on at that moment and shows the result in the chat, but may not mention it in the call.

### Cost and data

The paid tier is charged by use, for speech mainly by the length of the sound it hears or makes. The API is only available in [the countries and regions Google lists](https://ai.google.dev/gemini-api/docs/available-regions), which do not include mainland China or Hong Kong, and you must be 18 or older. When you use one of its models, what that job needs, such as your conversation, what you say or the text to be read aloud, is sent directly to Google. **On the free tier, Google uses what you send and what comes back to improve its products, and people may review it, so do not send anything sensitive.** Google says it does not do this on the paid tier, or for users in the European Economic Area, Switzerland or the United Kingdom. On both tiers it keeps logs for a limited time to detect misuse. See Google's [API terms](https://ai.google.dev/gemini-api/terms) and [privacy policy](https://policies.google.com/privacy).
