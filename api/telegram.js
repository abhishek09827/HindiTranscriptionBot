import axios from "axios";
import Groq from "groq-sdk";
import FormData from "form-data";
import { File } from "undici";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_MESSAGE_LIMIT = 4000; // safer than 4096
const MAX_AUDIO_BYTES = 20 * 1024 * 1024; // 20MB safety limit

function getGroqClient() {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error("Missing GROQ_API_KEY");
  }
  return new Groq({ apiKey });
}

/**
 * Basic validation of Telegram webhook body.
 * Only checks structure, not content.
 */
function isValidTelegramUpdate(body) {
  if (!body || typeof body !== "object") return false;
  if (typeof body.update_id !== "number") return false;
  if (!body.message || typeof body.message !== "object") return false;
  const msg = body.message;
  if (!msg.chat || typeof msg.chat.id === "undefined") return false;
  // require at least one of voice, audio, or document
  if (!msg.voice && !msg.audio && !msg.document) return false;
  return true;
}

function getChatId(update) {
  return update?.message?.chat?.id;
}

/**
 * Extract a usable file reference from Telegram message.
 */
function extractFileInfo(message) {
  if (message.voice && message.voice.file_id) {
    return {
      file_id: message.voice.file_id,
      mime_type: message.voice.mime_type || "audio/ogg",
      file_name: "voice.ogg"
    };
  }
  if (message.audio && message.audio.file_id) {
    return {
      file_id: message.audio.file_id,
      mime_type: message.audio.mime_type || "audio/mpeg",
      file_name: message.audio.file_name || "audio.mp3"
    };
  }
  if (message.document && message.document.file_id) {
    return {
      file_id: message.document.file_id,
      mime_type: message.document.mime_type || "application/octet-stream",
      file_name: message.document.file_name || "audio"
    };
  }
  return null;
}

function isSupportedMimeType(mime) {
  if (!mime) return true; // Whisper will try; we handle errors.
  const allowed = [
    "audio/ogg",
    "audio/webm",
    "audio/mpeg",
    "audio/mp3",
    "audio/wav",
    "audio/x-wav",
    "audio/3gpp",
    "audio/3gpp2",
    "audio/mp4",
    "audio/aac",
    "audio/x-m4a",
    "video/mp4",
    "application/octet-stream"
  ];
  return allowed.includes(mime);
}

async function sendTelegramMessage(chatId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN");
  }

  const url = `${TELEGRAM_API_BASE}/bot${token}/sendMessage`;

  // Ensure we never exceed Telegram limits.
  const safeText =
    typeof text === "string"
      ? text.slice(0, TELEGRAM_MESSAGE_LIMIT)
      : "Unexpected error";

  await axios.post(
    url,
    {
      chat_id: chatId,
      text: safeText
    },
    {
      timeout: 15000
    }
  );
}

async function sendTelegramDocument(chatId, fileBuffer, fileName, caption) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN");
  }

  const url = `${TELEGRAM_API_BASE}/bot${token}/sendDocument`;
  const form = new FormData();

  form.append("chat_id", String(chatId));
  form.append("document", fileBuffer, {
    filename: fileName,
    contentType: "text/plain"
  });
  if (caption) {
    form.append("caption", caption.slice(0, 1024));
  }

  await axios.post(url, form, {
    headers: {
      ...form.getHeaders()
    },
    maxBodyLength: Infinity,
    timeout: 20000
  });
}

async function getTelegramFileUrl(fileId) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN");
  }

  const url = `${TELEGRAM_API_BASE}/bot${token}/getFile`;
  const res = await axios.post(
    url,
    {
      file_id: fileId
    },
    { timeout: 10000 }
  );

  if (!res.data || !res.data.ok || !res.data.result?.file_path) {
    throw new Error("Failed to get file_path from Telegram");
  }

  const filePath = res.data.result.file_path;
  return `${TELEGRAM_API_BASE}/file/bot${token}/${filePath}`;
}

async function downloadTelegramFile(fileUrl) {
  const res = await axios.get(fileUrl, {
    responseType: "arraybuffer",
    timeout: 30000,
    maxContentLength: MAX_AUDIO_BYTES
  });

  const buffer = Buffer.from(res.data);
  if (buffer.length > MAX_AUDIO_BYTES) {
    throw new Error("Audio file too large");
  }
  return buffer;
}

async function transcribeWithGroq(audioBuffer, mimeType, fileName) {
  const groq = getGroqClient();

  // Wrap the in-memory buffer in a File so it is fetch-compatible for the SDK.
  const file = new File([audioBuffer], fileName || "audio.ogg", {
    type: mimeType || "audio/ogg"
  });

  const transcription = await groq.audio.transcriptions.create({
    file,
    model: "whisper-large-v3",
    language: "hi",
    response_format: "text"
  });

  // For response_format: "text", Groq returns plain text.
  return typeof transcription === "string"
    ? transcription
    : transcription.text || "";
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  try {
    const body = req.body;

    if (!isValidTelegramUpdate(body)) {
      // Do not echo content; keep logs minimal.
      console.warn("Invalid Telegram update structure");
      res.status(200).json({ ok: true }); // avoid retries
      return;
    }

    const chatId = getChatId(body);
    const message = body.message;

    const fileInfo = extractFileInfo(message);
    if (!fileInfo || !fileInfo.file_id) {
      // Try to inform the user if we can.
      if (chatId) {
        try {
          await sendTelegramMessage(
            chatId,
            "कृपया वॉइस नोट, ऑडियो या डॉक्यूमेंट फाइल भेजें।"
          );
        } catch (e) {
          console.error("Failed to send missing file_id message");
        }
      }
      res.status(200).json({ ok: true });
      return;
    }

    if (!isSupportedMimeType(fileInfo.mime_type)) {
      try {
        await sendTelegramMessage(
          chatId,
          "यह ऑडियो फॉर्मेट अभी सपोर्टेड नहीं है। कृपया किसी दूसरे फॉर्मेट में भेजें (जैसे OGG, MP3, M4A)।"
        );
      } catch (e) {
        console.error("Failed to send unsupported format message");
      }
      res.status(200).json({ ok: true });
      return;
    }

    let transcriptionText = "";

    try {
      // 1) Get Telegram file URL
      const fileUrl = await getTelegramFileUrl(fileInfo.file_id);

      // 2) Download audio into memory
      const audioBuffer = await downloadTelegramFile(fileUrl);

      // 3) Transcribe with Groq Whisper
      transcriptionText = await transcribeWithGroq(
        audioBuffer,
        fileInfo.mime_type,
        fileInfo.file_name
      );
    } catch (err) {
      console.error("Error during audio fetch/transcription:", {
        name: err?.name,
        message: err?.message
      });

      try {
        await sendTelegramMessage(
          chatId,
          "ऑडियो प्रोसेस करते समय कोई समस्या हुई। कृपया दोबारा कोशिश करें।"
        );
      } catch (e) {
        console.error("Failed to send generic error message");
      }

      res.status(200).json({ ok: true });
      return;
    }

    if (!transcriptionText || typeof transcriptionText !== "string") {
      try {
        await sendTelegramMessage(
          chatId,
          "ट्रांसक्रिप्शन खाली है या पढ़ा नहीं जा सका।"
        );
      } catch (e) {
        console.error("Failed to send empty transcription message");
      }
      res.status(200).json({ ok: true });
      return;
    }

    const preview = transcriptionText.slice(0, TELEGRAM_MESSAGE_LIMIT);
    const fullBuffer = Buffer.from(transcriptionText, "utf8");

    // 4) Send message preview
    try {
      await sendTelegramMessage(
        chatId,
        preview
      );
    } catch (e) {
      console.error("Failed to send transcription preview message");
      // Continue: still try to send document
    }

    // 5) Send full transcription as in-memory .txt
    try {
      await sendTelegramDocument(
        chatId,
        fullBuffer,
        "transcription.txt",
        "पूरा ट्रांसक्रिप्शन फ़ाइल के रूप में भेजा गया है।"
      );
    } catch (e) {
      console.error("Failed to send transcription document");
    }

    // Nothing stored; response ends request lifecycle.
    res.status(200).json({ ok: true });
  } catch (err) {
    // Catch-all to avoid Telegram retries. Do not log content.
    console.error("Unhandled error in Telegram webhook handler:", {
      name: err?.name,
      message: err?.message
    });

    try {
      // If we can infer chat, try a minimal error message.
      if (req.body && getChatId(req.body)) {
        await sendTelegramMessage(
          getChatId(req.body),
          "सर्वर पर अस्थायी समस्या है। कृपया थोड़ी देर बाद दोबारा कोशिश करें।"
        );
      }
    } catch {
      // ignore secondary failures
    }

    res.status(200).json({ ok: true });
  }
}


