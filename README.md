## HindiTranscribe – Stateless Telegram Hindi Transcription Bot

**Stack**: Node.js (Vercel serverless), Groq Whisper (`whisper-large-v3` via OpenAI SDK), Telegram Bot API, fully in‑memory (no disk, DB, or cloud storage).

### Folder structure

- **`package.json`**: Dependencies and scripts  
- **`vercel.json`**: Vercel function/runtime configuration  
- **`api/telegram.js`**: Telegram webhook handler (stateless, in‑memory)

### Environment variables

Set these in your Vercel project (Project Settings → Environment Variables):

- **`TELEGRAM_BOT_TOKEN`** – Bot token from `@BotFather`
- **`GROQ_API_KEY`** – Groq API key

After setting or changing env vars, redeploy or run `vercel dev` again.

### Install & local development

```bash
cd "E:/Personal Projects/HindiTranscribe"
npm install
npm install -g vercel
vercel dev
```

By default, Vercel dev will expose the function at:

- `http://localhost:3000/api/telegram`

You can use a tunneling tool (e.g. `ngrok`) if you want to test Telegram webhooks against your local dev server.

### Deployment to Vercel

From the project root:

```bash
vercel
vercel --prod
```

Your production URL will look like:

- `https://YOUR_PROJECT_NAME.vercel.app`

The Telegram webhook endpoint will then be:

- `https://YOUR_PROJECT_NAME.vercel.app/api/telegram`

### Telegram webhook setup

Replace the placeholders and run this once (from any shell, or use a browser):

```bash
curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook?url=https://YOUR_PROJECT_NAME.vercel.app/api/telegram"
```

Or in PowerShell:

```powershell
Invoke-WebRequest -Uri "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook?url=https://YOUR_PROJECT_NAME.vercel.app/api/telegram"
```

To check the webhook status:

```bash
curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getWebhookInfo"
```

### Runtime behavior (stateless, in‑memory)

- User sends a **voice note / audio / document** to the bot.
- Vercel invokes `api/telegram.js`:
  - Validates the Telegram webhook body.
  - Calls `getFile` to obtain the Telegram file path.
  - Downloads the file into a **Buffer** (memory only), enforcing a ~20MB limit.
  - Wraps the Buffer in a `File` instance and calls Groq Whisper (`whisper-large-v3`) via the **OpenAI SDK** (`baseURL = "https://api.groq.com/openai/v1"`).
  - Receives the full Hindi transcription as plain text.
  - Sends back:
    - A **Telegram message** with the first **4000 characters** of the transcription.
    - A **`.txt` document** (generated from memory only) containing the full transcription.
- No filesystem writes, no database, and no cloud storage are used; all data lives only for the duration of the request.

### Edge cases & error handling

- **Missing file_id / no audio**: Bot responds asking the user to send a voice note, audio, or document.
- **Unsupported format**: Bot replies that the format is not supported and requests a different one (e.g. OGG, MP3, M4A).
- **Large audio (> ~20MB)**: Request fails gracefully with a generic retry message.
- **Groq / network / Telegram errors**: User receives a safe, generic error message in Hindi; server logs contain only minimal metadata (no audio/text content).
- **Long transcription**: Message is truncated to 4000 chars; full text is always returned as an in‑memory `.txt` document.

This design is fully **stateless**, compatible with **Vercel serverless**, and uses only in‑memory buffers for all audio and text handling.


