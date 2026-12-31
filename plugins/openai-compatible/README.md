Connect Athena to any service that speaks the OpenAI format, whether it is a company's gateway, a hosted service or a program running on your own computer.

### Getting started

1. Find the service's address, and its API key if it asks for one.
2. Install the plugin, then add a connection in its settings with that address and key. You can add more than one connection.
3. On the Models page, choose the connection's models for the jobs you want. Voices are chosen on the Voice page.

### Where you can use it

Depending on what the service and its models can do:

- Conversation
- Looking at pictures
- Making pictures
- Memory and search (embeddings)
- Walkie-talkie and voice messages
- Reading replies aloud

The voices are the ones the service lists. If it lists none, it picks the voice itself.

"OpenAI format" does not mean every feature works. If something fails, check the service's own documentation.

### Live calls

The service must list a supported GPT Realtime model ID and implement the OpenAI Realtime WebSocket protocol at its configured base URL. A chat endpoint alone cannot take a call. Select it under Models → Live calls for the next call. The service receives microphone audio, language and voice preferences, relevant recent messages, names, task context and tool results. The service bills your account. Previews use Phi Cloud, so the actual voice and pace may differ.

### Cost and data

Any cost is set by the service you connect. When you use one of its models, what that job needs, such as your conversation or your recording, is sent to the address you entered. How it is kept and used is up to that service, so only connect services you trust.
