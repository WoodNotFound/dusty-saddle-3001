Use your own Soniox account for two-way audio calls with [Omnio](https://docs.soniox.com/api-reference/interactions/).

### Getting started

1. Create a project API key in the [Soniox console](https://console.soniox.com/). Enable access to Interactions.
2. Install the plugin and save the key in its settings.
3. In Models, open Live calls and choose Soniox and an available Omnio model. The change applies on your next call.
4. Choose the voice for calls under Settings → Voice. Each voice speaks one language as its own. To let you listen to one, Athena holds a short call, which Soniox bills too.

### Cost and data

Soniox bills your project for calls. The connection test lists available interaction models without placing a call. During a call the plugin sends microphone audio, voice and language preferences, relevant recent chat, names, task context and any tool results to Soniox. It requests deletion of the interaction when the call closes. A dropped network connection can prevent deletion. See the [Soniox privacy policy](https://soniox.com/privacy).
