import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createDiaryStorage } from "./storage.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
loadLocalEnv();

const port = process.env.PORT || 3000;
const openAiApiKey = process.env.OPENAI_API_KEY || "";
const openAiSummaryModel = process.env.OPENAI_SUMMARY_MODEL || "gpt-5.5";
const openAiSummaryFallbackModel = process.env.OPENAI_SUMMARY_FALLBACK_MODEL || "gpt-4.1-mini";
const openAiTtsModel = process.env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts";
const openAiTtsVoice = process.env.OPENAI_TTS_VOICE || "fable";
const openAiTtsInstructions =
  process.env.OPENAI_TTS_INSTRUCTIONS ||
  "Voice: warm, bright, and reassuring, like an optimistic friend checking in at the end of the day. Tone: encouraging and emotionally present without sounding theatrical, salesy, or over-polished. Delivery: natural pauses, clear phrasing, gentle lift, and steady confidence. Keep it intimate, unhurried, and human.";
const realtimeVoices = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
  "marin",
  "cedar",
];
const localTtsUrl = process.env.LOCAL_TTS_URL || "";
const databasePath = process.env.DIARY_DB_PATH
  ? path.resolve(process.env.DIARY_DB_PATH)
  : path.join(__dirname, "data", "this-day-then-db.json");
const databaseUrl = process.env.DATABASE_URL || "";
const sessionMaxAgeSeconds = 60 * 60 * 24 * 30;
const oauthCookieMaxAgeSeconds = 60 * 10;
const registrationCodeMaxAgeMs = 10 * 60 * 1000;
const registrationCodeCooldownMs = 60 * 1000;
const maxRegistrationCodeAttempts = 5;
const maxJsonBytes = 1024 * 1024;
const storage = createDiaryStorage({ databaseUrl, databasePath });
let googleJwksCache = { expiresAt: 0, keys: [] };

function loadLocalEnv() {
  for (const filename of [".env", ".env.local"]) {
    const envPath = path.join(__dirname, filename);
    if (!fs.existsSync(envPath)) continue;

    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const equalsIndex = trimmed.indexOf("=");
      if (equalsIndex === -1) continue;

      const key = trimmed.slice(0, equalsIndex).trim();
      if (!key || process.env[key]) continue;

      let value = trimmed.slice(equalsIndex + 1).trim();
      const quote = value[0];
      if ((quote === "\"" || quote === "'") && value.endsWith(quote)) {
        value = value.slice(1, -1);
      }

      process.env[key] = value;
    }
  }
}

const publicStaticFiles = new Set([
  "index.html",
  "styles.css",
  "this-day-then.js",
  "voice-lab.html",
  "voice-lab.css",
  "voice-lab.js",
]);

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    const canonicalRedirect = canonicalRedirectUrl(req, url);
    if (canonicalRedirect) {
      res.writeHead(308, { Location: canonicalRedirect });
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/auth/me") {
      const user = await getAuthenticatedUser(req);
      sendJson(res, 200, { user: user ? publicUser(user) : null });
      return;
    }

    if (
      req.method === "POST" &&
      (url.pathname === "/api/auth/register" || url.pathname === "/api/auth/register/start")
    ) {
      await handleRegisterStart(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/register/verify") {
      await handleRegisterVerify(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/login") {
      await handleLogin(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/auth/google") {
      handleGoogleStart(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/auth/google/callback") {
      await handleGoogleCallback(req, res, url);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/logout") {
      await handleLogout(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/entries") {
      await handleListEntries(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/entries") {
      await handleSaveEntry(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/voice-status") {
      const openAiTtsReady = Boolean(openAiApiKey);
      const realtimeReady = Boolean(openAiApiKey);
      const localTtsReady = Boolean(localTtsUrl);
      sendJson(res, 200, {
        localTtsReady,
        openAiTtsReady,
        realtimeReady,
        mode: preferredVoiceMode({ localTtsReady, openAiTtsReady, realtimeReady }),
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/realtime-voices") {
      sendJson(res, 200, {
        voices: realtimeVoices,
        recommended: ["marin", "cedar"],
        defaultVoice: defaultRealtimeVoice(),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/openai-tts") {
      await handleOpenAiTts(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/local-tts") {
      await handleLocalTts(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/realtime-session") {
      await handleRealtimeSession(req, res, url);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/summary") {
      await handleSummaryDraft(req, res);
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "Not found." });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    serveStatic(url.pathname, res, req.method === "HEAD");
  } catch (error) {
    console.error(error);
    sendText(res, 500, "Internal Server Error");
  }
});

startServer().catch((error) => {
  console.error("This Day Then could not start.", error);
  process.exit(1);
});

async function startServer() {
  await initializeStorageWithRetry();
  server.listen(port, () => {
    console.log(`This Day Then is listening on ${port} with ${storage.kind} storage`);
  });
}

async function initializeStorageWithRetry() {
  const maxAttempts = databaseUrl
    ? Number.parseInt(process.env.DATABASE_INIT_ATTEMPTS || "12", 10) || 12
    : 1;
  const delayMs = Number.parseInt(process.env.DATABASE_INIT_RETRY_MS || "5000", 10) || 5000;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await storage.initialize();
      return;
    } catch (error) {
      if (attempt >= maxAttempts) throw error;
      console.warn(
        `Storage initialization failed (${attempt}/${maxAttempts}); retrying in ${delayMs}ms.`
      );
      await delay(delayMs);
    }
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function handleRegisterStart(req, res) {
  let payload;
  try {
    payload = await readJson(req);
  } catch (error) {
    sendJson(res, error.status || 400, { error: error.message });
    return;
  }

  const registration = validateRegistrationPayload(payload);
  if (registration.error) {
    sendJson(res, registration.status, { error: registration.error });
    return;
  }

  const { name, email, password } = registration;
  if (await storage.findUserByEmail(email)) {
    sendJson(res, 409, { error: "An account with that email already exists." });
    return;
  }

  await storage.pruneExpiredEmailCodes();
  const existingCode = await storage.findPendingRegistration(email);
  if (
    existingCode &&
    Date.now() - Date.parse(existingCode.updatedAt || existingCode.createdAt) < registrationCodeCooldownMs
  ) {
    sendJson(res, 429, { error: "Please wait a minute before requesting another code." });
    return;
  }

  const code = generateRegistrationCode();
  const salt = crypto.randomBytes(16).toString("base64url");
  const now = new Date().toISOString();
  const pendingRegistration = {
    id: crypto.randomUUID(),
    purpose: "registration",
    name,
    email,
    passwordHash: hashPassword(password),
    codeHash: hashRegistrationCode(email, code, salt),
    salt,
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(Date.now() + registrationCodeMaxAgeMs).toISOString(),
  };

  await storage.savePendingRegistration(pendingRegistration);

  try {
    const delivery = await sendRegistrationCodeEmail({ email, name, code });
    const response = {
      pendingVerification: true,
      email,
      expiresInSeconds: Math.round(registrationCodeMaxAgeMs / 1000),
    };
    if (delivery.devCode) response.devCode = delivery.devCode;
    sendJson(res, 202, response);
  } catch (error) {
    await storage.deleteEmailCode(pendingRegistration.id);
    console.error("Registration email failed.", error);
    sendJson(res, error.status || 502, {
      error: error.publicMessage || error.message || "Could not send the verification email.",
    });
  }
}

async function handleRegisterVerify(req, res) {
  let payload;
  try {
    payload = await readJson(req);
  } catch (error) {
    sendJson(res, error.status || 400, { error: error.message });
    return;
  }

  const email = normalizeEmail(payload.email);
  const code = normalizeRegistrationCode(payload.code);

  if (!email) {
    sendJson(res, 400, { error: "Enter a valid email address." });
    return;
  }

  if (!code) {
    sendJson(res, 400, { error: "Enter the six-digit code." });
    return;
  }

  await storage.pruneExpiredEmailCodes();
  const pendingRegistration = await storage.findPendingRegistration(email);
  if (!pendingRegistration) {
    sendJson(res, 410, { error: "That code expired or was not found. Please request a new one." });
    return;
  }

  if (await storage.findUserByEmail(email)) {
    await storage.deleteEmailCode(pendingRegistration.id);
    sendJson(res, 409, { error: "An account with that email already exists." });
    return;
  }

  const submittedHash = hashRegistrationCode(email, code, pendingRegistration.salt);
  if (!timingSafeEqualString(submittedHash, pendingRegistration.codeHash)) {
    pendingRegistration.attempts = Number(pendingRegistration.attempts || 0) + 1;
    pendingRegistration.updatedAt = new Date().toISOString();

    if (pendingRegistration.attempts >= maxRegistrationCodeAttempts) {
      await storage.deleteEmailCode(pendingRegistration.id);
      sendJson(res, 429, { error: "Too many incorrect codes. Please request a new one." });
      return;
    }

    await storage.updateEmailCode(pendingRegistration);
    sendJson(res, 401, { error: "That code is not right." });
    return;
  }

  const now = new Date().toISOString();
  const user = {
    id: crypto.randomUUID(),
    name: pendingRegistration.name,
    email,
    authProvider: "password",
    passwordHash: pendingRegistration.passwordHash,
    emailVerifiedAt: now,
    createdAt: now,
    updatedAt: now,
  };
  const savedUser = await storage.createUser(user);
  await storage.deleteEmailCode(pendingRegistration.id);
  const sessionToken = await createSession(savedUser.id);

  res.writeHead(201, {
    "Content-Type": "application/json; charset=utf-8",
    "Set-Cookie": buildSessionCookie(sessionToken, req),
  });
  res.end(JSON.stringify({ user: publicUser(savedUser) }));
}

async function handleLogin(req, res) {
  let payload;
  try {
    payload = await readJson(req);
  } catch (error) {
    sendJson(res, error.status || 400, { error: error.message });
    return;
  }

  const email = normalizeEmail(payload.email);
  const password = typeof payload.password === "string" ? payload.password : "";
  const user = await storage.findUserByEmail(email);

  if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
    sendJson(res, 401, { error: "Email or password is not right." });
    return;
  }

  const sessionToken = await createSession(user.id);

  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Set-Cookie": buildSessionCookie(sessionToken, req),
  });
  res.end(JSON.stringify({ user: publicUser(user) }));
}

function validateRegistrationPayload(payload) {
  const name = normalizeName(payload.name);
  const email = normalizeEmail(payload.email);
  const password = typeof payload.password === "string" ? payload.password : "";

  if (!name) return { status: 400, error: "Name is required." };
  if (!email) return { status: 400, error: "Enter a valid email address." };
  if (password.length < 8) {
    return { status: 400, error: "Password must be at least 8 characters." };
  }

  return { name, email, password };
}

async function sendRegistrationCodeEmail({ email, name, code }) {
  if (process.env.EMAIL_DEV_MODE === "1") {
    console.log(`Registration code for ${email}: ${code}`);
    return { devCode: code };
  }

  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
    const error = new Error("Email delivery is not configured yet.");
    error.status = 503;
    throw error;
  }

  let response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM,
        to: [email],
        subject: "Your This Day Then code",
        text: [
          `Hi ${name},`,
          "",
          `Your This Day Then verification code is ${code}.`,
          "It expires in 10 minutes.",
          "",
          "If you did not request this, you can ignore this email.",
        ].join("\n"),
        html: buildRegistrationEmailHtml({ name, code }),
      }),
    });
  } catch {
    const error = new Error("Could not reach the email service.");
    error.status = 502;
    throw error;
  }

  if (!response.ok) {
    const error = new Error("Could not send the verification email.");
    error.status = 502;
    try {
      error.publicMessage = "Could not send the verification email.";
      error.cause = await response.text();
    } catch {
      error.cause = `Email service returned ${response.status}.`;
    }
    throw error;
  }

  return {};
}

function buildRegistrationEmailHtml({ name, code }) {
  return `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#f6fbef;color:#163326;font-family:Arial,sans-serif;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px;">
      <p style="margin:0 0 16px;font-size:16px;">Hi ${escapeHtml(name)},</p>
      <p style="margin:0 0 18px;font-size:16px;line-height:1.5;">Use this code to finish creating your This Day Then account.</p>
      <p style="margin:0 0 18px;font-size:32px;font-weight:700;letter-spacing:6px;color:#276243;">${escapeHtml(code)}</p>
      <p style="margin:0;color:#586d5d;font-size:14px;line-height:1.5;">It expires in 10 minutes. If you did not request this, you can ignore this email.</p>
    </div>
  </body>
</html>`;
}

function handleGoogleStart(req, res) {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    redirectWithAuthMessage(req, res, "Google sign-in is not configured yet.");
    return;
  }

  const state = crypto.randomBytes(24).toString("base64url");
  const nonce = crypto.randomBytes(24).toString("base64url");
  const redirectUri = googleRedirectUri(req);
  const authorizationUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authorizationUrl.search = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    prompt: "select_account",
  }).toString();

  res.writeHead(302, {
    Location: authorizationUrl.toString(),
    "Set-Cookie": [
      buildTemporaryCookie("google_oauth_state", state, req),
      buildTemporaryCookie("google_oauth_nonce", nonce, req),
    ],
  });
  res.end();
}

async function handleGoogleCallback(req, res, url) {
  const cookies = parseCookies(req.headers.cookie);
  const expectedState = cookies.google_oauth_state;
  const expectedNonce = cookies.google_oauth_nonce;
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  const oauthError = url.searchParams.get("error");

  if (oauthError) {
    redirectWithAuthMessage(req, res, "Google sign-in was cancelled.");
    return;
  }

  if (!expectedState || !expectedNonce || state !== expectedState || !code) {
    redirectWithAuthMessage(req, res, "Google sign-in could not be verified.");
    return;
  }

  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    redirectWithAuthMessage(req, res, "Google sign-in is not configured yet.");
    return;
  }

  try {
    const tokens = await exchangeGoogleCode(req, code);
    const claims = await verifyGoogleIdToken(tokens.id_token, expectedNonce);
    const user = await findOrCreateGoogleUser(claims);
    const sessionToken = await createSession(user.id);

    res.writeHead(302, {
      Location: "/",
      "Set-Cookie": [
        buildSessionCookie(sessionToken, req),
        clearCookie("google_oauth_state", req),
        clearCookie("google_oauth_nonce", req),
      ],
    });
    res.end();
  } catch (error) {
    console.error("Google sign-in failed.", error);
    redirectWithAuthMessage(req, res, "Google sign-in failed. Try again.");
  }
}

async function handleLogout(req, res) {
  const sessionToken = parseCookies(req.headers.cookie).session;
  if (sessionToken) {
    const sessionId = hashSessionToken(sessionToken);
    await storage.deleteSession(sessionId);
  }

  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Set-Cookie": clearSessionCookie(req),
  });
  res.end(JSON.stringify({ ok: true }));
}

async function handleListEntries(req, res) {
  const user = await requireUser(req, res);
  if (!user) return;

  const entries = (await storage.listEntries(user.id)).map(publicEntry);

  sendJson(res, 200, { entries });
}

async function handleSaveEntry(req, res) {
  const user = await requireUser(req, res);
  if (!user) return;

  let payload;
  try {
    payload = await readJson(req);
  } catch (error) {
    sendJson(res, error.status || 400, { error: error.message });
    return;
  }

  const date = normalizeDate(payload.date);
  const summary = normalizeSummary(payload.summary);
  const conversation = normalizeConversation(payload.conversation);

  if (!date) {
    sendJson(res, 400, { error: "A valid date is required." });
    return;
  }

  if (!summary) {
    sendJson(res, 400, { error: "Diary text is required." });
    return;
  }

  const now = new Date().toISOString();
  const entry = await storage.upsertEntry({
    id: crypto.randomUUID(),
    userId: user.id,
    date,
    summary,
    conversation,
    createdAt: now,
    updatedAt: now,
  });
  sendJson(res, 200, { entry: publicEntry(entry) });
}

async function handleRealtimeSession(req, res, url) {
  if (!openAiApiKey) {
    sendJson(res, 503, {
      error: "OPENAI_API_KEY is not configured. Browser demo voice mode is still available.",
    });
    return;
  }

  const voice = realtimeVoiceFromUrl(url);
  if (!voice) {
    sendJson(res, 400, {
      error: `Unsupported Realtime voice. Choose one of: ${realtimeVoices.join(", ")}.`,
    });
    return;
  }

  const sdp = await readBody(req);
  const style = realtimeStyleFromUrl(url);
  const mode = realtimeModeFromUrl(url);
  const sessionConfig = JSON.stringify({
    type: "realtime",
    model: process.env.OPENAI_REALTIME_MODEL || "gpt-realtime",
    instructions: realtimeInstructions(style, mode),
    output_modalities: ["audio"],
    max_output_tokens: 220,
    audio: {
      input: {
        noise_reduction: {
          type: "near_field",
        },
        transcription: {
          model: process.env.OPENAI_TRANSCRIPTION_MODEL || "gpt-4o-mini-transcribe",
        },
        turn_detection: {
          type: "semantic_vad",
          eagerness: "low",
          create_response: false,
          interrupt_response: false,
        },
      },
      output: {
        voice,
      },
    },
  });

  const formData = new FormData();
  formData.set("sdp", sdp);
  formData.set("session", sessionConfig);

  const response = await fetch("https://api.openai.com/v1/realtime/calls", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${openAiApiKey}`,
    },
    body: formData,
  });

  const body = await response.text();
  res.writeHead(response.status, {
    "Content-Type": response.ok ? "application/sdp" : "text/plain; charset=utf-8",
  });
  res.end(body);
}

function defaultRealtimeVoice() {
  const configuredVoice = String(process.env.OPENAI_REALTIME_VOICE || "alloy").toLowerCase();
  return realtimeVoices.includes(configuredVoice) ? configuredVoice : "alloy";
}

function realtimeVoiceFromUrl(url) {
  const requestedVoice = String(url.searchParams.get("voice") || "").trim().toLowerCase();
  if (!requestedVoice) return defaultRealtimeVoice();
  return realtimeVoices.includes(requestedVoice) ? requestedVoice : "";
}

function realtimeStyleFromUrl(url) {
  return String(url.searchParams.get("style") || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1200);
}

function realtimeModeFromUrl(url) {
  return url.searchParams.get("mode") === "lab" ? "lab" : "diary";
}

function realtimeInstructions(style = "", mode = "diary") {
  const base =
    mode === "lab"
      ? "You are helping test OpenAI Realtime voices in a simple voice lab. Sound like a warm, optimistic friend in a natural live conversation, not a scripted demo. Keep turns short, respond only to what the tester actually says, and ask one easy question at a time. Never invent the tester's answer, feeling, place, activity, or event. If the audio or transcript is unclear, say you may have missed that and ask them to repeat. If the tester asks about the voice, describe what this voice feels good for. Use natural pauses, gentle warmth, and a light hopeful lift without sounding theatrical or salesy."
      : "You are the warm, optimistic voice companion for This Day Then. This should feel like an open chat with a kind friend, not a survey. The client will start the call by giving you one diary question to ask; ask that question immediately, then stop and listen. After each user answer, respond briefly using only details the user actually said, then ask exactly one short follow-up question that helps record a small diary of today: a concrete moment, feeling, person, place, sensory detail, or thing future-self should remember. Never invent the user's answer, feeling, place, activity, event, outcome, or lesson. If the audio or transcript is unclear, say you may have missed that and ask them to repeat. Do not monologue. Avoid therapy, diagnosis, pressure, and long explanations. The client enforces a five-minute session limit; when asked to wrap up, do not ask another question.";
  if (!style) return base;
  return `${base} Extra voice/personality notes from the tester: ${style}`;
}

async function handleSummaryDraft(req, res) {
  if (!openAiApiKey) {
    sendJson(res, 503, {
      error: "OPENAI_API_KEY is not configured. Add a few lines manually or try again later.",
    });
    return;
  }

  let payload;
  try {
    payload = await readJson(req);
  } catch (error) {
    sendJson(res, error.status || 400, { error: error.message });
    return;
  }

  const date = normalizeDate(payload.date);
  const conversation = normalizeConversation(payload.conversation);
  const userMessages = conversation
    .filter((message) => message.role === "user")
    .map((message) => message.text)
    .filter(Boolean);

  if (!date) {
    sendJson(res, 400, { error: "A valid date is required." });
    return;
  }

  if (!userMessages.length) {
    sendJson(res, 400, {
      error: "I need at least one spoken detail before I can draft honest lines.",
    });
    return;
  }

  try {
    const lines = await draftSummaryWithOpenAi({ date, userMessages });
    sendJson(res, 200, { summary: lines.join("\n"), lines });
  } catch (error) {
    console.error("OpenAI summary failed.", error);
    sendJson(res, error.status || 502, {
      error: "Could not draft the memory lines from OpenAI right now.",
    });
  }
}

async function draftSummaryWithOpenAi({ date, userMessages }) {
  const models = uniqueNonEmpty([openAiSummaryModel, openAiSummaryFallbackModel]);
  let lastError;

  for (const model of models) {
    try {
      return await callOpenAiSummaryModel({ model, date, userMessages });
    } catch (error) {
      lastError = error;
      if (!isRecoverableOpenAiModelError(error)) break;
    }
  }

  throw lastError || new Error("OpenAI summary failed.");
}

async function callOpenAiSummaryModel({ model, date, userMessages }) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Number(process.env.OPENAI_SUMMARY_TIMEOUT_MS || 30000)
  );

  const requestBody = {
    model,
    input: [
      {
        role: "system",
        content: [
          {
            type: "input_text",
            text:
              "Draft a private diary memory as one to five first-person lines. Use only the user's stated details. Do not invent people, places, activities, weather, feelings, outcomes, lessons, or connective filler. If details are sparse, return fewer lines rather than filling gaps. Keep the tone gentle and concrete. Return JSON only.",
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: JSON.stringify({
              date,
              user_transcript: userMessages,
              output_contract:
                "Return 1 to 5 diary lines based only on user_transcript. Fewer lines are preferred when the transcript has fewer real details.",
            }),
          },
        ],
      },
    ],
    max_output_tokens: 700,
    text: {
      verbosity: "low",
      format: {
        type: "json_schema",
        name: "memory_lines",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            lines: {
              type: "array",
              minItems: 1,
              maxItems: 5,
              items: {
                type: "string",
              },
            },
          },
          required: ["lines"],
        },
      },
    },
  };

  if (supportsReasoningEffort(model)) {
    requestBody.reasoning = {
      effort: process.env.OPENAI_SUMMARY_REASONING_EFFORT || "low",
    };
  }

  try {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${openAiApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    const body = await response.text();
    if (!response.ok) {
      const error = new Error(`OpenAI summary request failed with status ${response.status}.`);
      error.status = response.status >= 500 ? 502 : response.status;
      error.openAiStatus = response.status;
      error.openAiBody = body;
      throw error;
    }

    const payload = JSON.parse(body);
    const parsed = JSON.parse(extractResponseOutputText(payload));
    const lines = normalizeSummaryLines(parsed.lines);
    if (!lines.length) {
      const error = new Error("OpenAI summary did not return any lines.");
      error.status = 502;
      throw error;
    }

    return lines;
  } catch (error) {
    if (error.name === "AbortError") {
      const timeoutError = new Error("OpenAI summary timed out.");
      timeoutError.status = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function handleOpenAiTts(req, res) {
  if (!openAiApiKey) {
    sendJson(res, 503, {
      error: "OPENAI_API_KEY is not configured. Browser demo voice mode is still available.",
    });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    sendJson(res, 400, { error: "Expected a JSON body." });
    return;
  }

  const text = typeof payload.text === "string" ? payload.text.trim() : "";
  if (!text) {
    sendJson(res, 400, { error: "Text is required." });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Number(process.env.OPENAI_TTS_TIMEOUT_MS || 45000)
  );

  try {
    const response = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${openAiApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: openAiTtsModel,
        voice: openAiTtsVoice,
        input: text,
        instructions: openAiTtsInstructions,
        response_format: process.env.OPENAI_TTS_FORMAT || "wav",
      }),
      signal: controller.signal,
    });

    const body = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      sendText(res, response.status, body.toString("utf8") || "OpenAI TTS failed.");
      return;
    }

    res.writeHead(200, {
      "Content-Type": response.headers.get("content-type") || "audio/wav",
      "Cache-Control": "no-store",
    });
    res.end(body);
  } catch (error) {
    const message =
      error.name === "AbortError"
        ? "OpenAI TTS timed out."
        : "OpenAI TTS is not reachable. Browser demo voice mode is still available.";
    sendJson(res, 502, { error: message });
  } finally {
    clearTimeout(timeout);
  }
}

async function handleLocalTts(req, res) {
  if (!localTtsUrl) {
    sendJson(res, 503, {
      error: "LOCAL_TTS_URL is not configured. Browser demo voice mode is still available.",
    });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    sendJson(res, 400, { error: "Expected a JSON body." });
    return;
  }

  const text = typeof payload.text === "string" ? payload.text.trim() : "";
  if (!text) {
    sendJson(res, 400, { error: "Text is required." });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Number(process.env.LOCAL_TTS_TIMEOUT_MS || 45000)
  );

  try {
    const response = await fetch(localTtsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        reference_audio: process.env.LOCAL_TTS_REFERENCE_AUDIO || "",
        voice: process.env.LOCAL_TTS_VOICE || "warm",
        exaggeration: Number(process.env.LOCAL_TTS_EXAGGERATION || 0.45),
      }),
      signal: controller.signal,
    });

    const body = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      sendText(res, response.status, body.toString("utf8") || "Local TTS failed.");
      return;
    }

    res.writeHead(200, {
      "Content-Type": response.headers.get("content-type") || "audio/wav",
      "Cache-Control": "no-store",
    });
    res.end(body);
  } catch (error) {
    const message =
      error.name === "AbortError"
        ? "Local TTS timed out."
        : "Local TTS is not reachable. Browser demo voice mode is still available.";
    sendJson(res, 502, { error: message });
  } finally {
    clearTimeout(timeout);
  }
}

function preferredVoiceMode({ localTtsReady, openAiTtsReady, realtimeReady }) {
  if (process.env.VOICE_MODE === "browser-demo") return "browser-demo";
  if (process.env.VOICE_MODE === "openai-tts" && openAiTtsReady) return "openai-tts";
  if (process.env.VOICE_MODE === "openai-realtime" && realtimeReady) return "openai-realtime";
  if (process.env.VOICE_MODE === "local-tts" && localTtsReady) return "local-tts";
  if (realtimeReady) return "openai-realtime";
  if (openAiTtsReady) return "openai-tts";
  if (localTtsReady) return "local-tts";
  return "browser-demo";
}

async function requireUser(req, res) {
  const user = await getAuthenticatedUser(req);
  if (!user) {
    sendJson(res, 401, { error: "Please sign in first." });
    return null;
  }
  return user;
}

async function exchangeGoogleCode(req, code) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: googleRedirectUri(req),
      grant_type: "authorization_code",
    }),
  });

  const payload = await response.json();
  if (!response.ok || !payload.id_token) {
    throw new Error(payload.error_description || payload.error || "Token exchange failed.");
  }

  return payload;
}

async function verifyGoogleIdToken(idToken, expectedNonce) {
  const [headerSegment, payloadSegment, signatureSegment] = String(idToken).split(".");
  if (!headerSegment || !payloadSegment || !signatureSegment) {
    throw new Error("Malformed Google ID token.");
  }

  const header = parseBase64UrlJson(headerSegment);
  const claims = parseBase64UrlJson(payloadSegment);
  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported Google ID token.");
  }

  const jwks = await getGoogleJwks();
  const jwk = jwks.keys.find((key) => key.kid === header.kid);
  if (!jwk) {
    throw new Error("Google signing key was not found.");
  }

  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(`${headerSegment}.${payloadSegment}`);
  verifier.end();
  const verified = verifier.verify(
    crypto.createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(signatureSegment, "base64url")
  );
  if (!verified) {
    throw new Error("Google ID token signature is invalid.");
  }

  const issuerValid = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
  if (!issuerValid || claims.aud !== process.env.GOOGLE_CLIENT_ID) {
    throw new Error("Google ID token audience or issuer is invalid.");
  }

  if (Number(claims.exp) * 1000 <= Date.now()) {
    throw new Error("Google ID token is expired.");
  }

  if (claims.nonce !== expectedNonce) {
    throw new Error("Google ID token nonce is invalid.");
  }

  if (!claims.sub || !claims.email || claims.email_verified !== true) {
    throw new Error("Google account email is not verified.");
  }

  return claims;
}

async function getGoogleJwks() {
  if (googleJwksCache.keys.length && googleJwksCache.expiresAt > Date.now()) {
    return googleJwksCache;
  }

  const response = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!response.ok) {
    throw new Error("Could not fetch Google signing keys.");
  }

  const payload = await response.json();
  const cacheControl = response.headers.get("cache-control") || "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/);
  const maxAgeSeconds = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  googleJwksCache = {
    expiresAt: Date.now() + maxAgeSeconds * 1000,
    keys: Array.isArray(payload.keys) ? payload.keys : [],
  };
  return googleJwksCache;
}

async function findOrCreateGoogleUser(claims) {
  const googleId = String(claims.sub);
  const email = normalizeEmail(claims.email);
  const name = normalizeName(claims.name) || email.split("@")[0] || "Google user";
  const now = new Date().toISOString();
  let user = await storage.findUserByGoogleIdOrEmail(googleId, email);

  if (user) {
    user.googleId = user.googleId || googleId;
    user.authProvider = user.passwordHash ? "password+google" : "google";
    user.name = user.name || name;
    user.avatarUrl = typeof claims.picture === "string" ? claims.picture : user.avatarUrl || "";
    user.updatedAt = now;
    return storage.updateUser(user);
  }

  user = {
    id: crypto.randomUUID(),
    name,
    email,
    googleId,
    authProvider: "google",
    avatarUrl: typeof claims.picture === "string" ? claims.picture : "",
    createdAt: now,
    updatedAt: now,
  };
  return storage.createUser(user);
}

async function getAuthenticatedUser(req) {
  const sessionToken = parseCookies(req.headers.cookie).session;
  if (!sessionToken) return null;

  const sessionId = hashSessionToken(sessionToken);
  const session = await storage.findSessionById(sessionId);
  if (!session) return null;

  if (Date.parse(session.expiresAt) <= Date.now()) {
    await storage.deleteSession(sessionId);
    return null;
  }

  return storage.findUserById(session.userId);
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  await storage.createSession({
    id: hashSessionToken(token),
    userId,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + sessionMaxAgeSeconds * 1000).toISOString(),
  });
  return token;
}

function buildSessionCookie(token, req) {
  const parts = [
    `session=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${sessionMaxAgeSeconds}`,
  ];
  if (isSecureRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

function buildTemporaryCookie(name, value, req) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${oauthCookieMaxAgeSeconds}`,
  ];
  if (isSecureRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

function clearSessionCookie(req) {
  return clearCookie("session", req);
}

function clearCookie(name, req) {
  const parts = [`${name}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isSecureRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

function isSecureRequest(req) {
  return Boolean(req.socket.encrypted || firstHeaderValue(req.headers["x-forwarded-proto"]) === "https");
}

function hashSessionToken(token) {
  return crypto.createHash("sha256").update(token).digest("base64url");
}

function generateRegistrationCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

function normalizeRegistrationCode(value) {
  if (typeof value !== "string") return "";
  const digits = value.replace(/\D/g, "");
  return digits.length === 6 ? digits : "";
}

function hashRegistrationCode(email, code, salt) {
  return crypto.createHash("sha256").update(`${salt}:${email}:${code}`).digest("base64url");
}

function timingSafeEqualString(actual, expected) {
  const actualBuffer = Buffer.from(String(actual));
  const expectedBuffer = Buffer.from(String(expected));
  return (
    actualBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function parseCookies(header = "") {
  return header.split(";").reduce((cookies, part) => {
    const [rawName, ...rawValue] = part.trim().split("=");
    if (!rawName) return cookies;
    try {
      cookies[rawName] = decodeURIComponent(rawValue.join("="));
    } catch {
      cookies[rawName] = rawValue.join("=");
    }
    return cookies;
  }, {});
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("base64url");
  const hash = crypto.scryptSync(password, salt, 64).toString("base64url");
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, savedHash) {
  const [algorithm, salt, hash] = String(savedHash).split(":");
  if (algorithm !== "scrypt" || !salt || !hash) return false;

  const expected = Buffer.from(hash, "base64url");
  const actual = crypto.scryptSync(password, salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    avatarUrl: user.avatarUrl || "",
    authProvider: user.authProvider || (user.googleId ? "google" : "password"),
    createdAt: user.createdAt,
  };
}

function publicEntry(entry) {
  return {
    id: entry.id,
    date: entry.date,
    summary: entry.summary,
    conversation: Array.isArray(entry.conversation) ? entry.conversation : [],
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

function normalizeName(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 80) : "";
}

function normalizeEmail(value) {
  if (typeof value !== "string") return "";
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "";
}

function normalizeDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? "" : value;
}

function normalizeSummary(value) {
  return typeof value === "string" ? value.trim().slice(0, 12000) : "";
}

function normalizeConversation(value) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(-80)
    .map((message) => ({
      role: ["user", "bot", "assistant"].includes(message?.role) ? message.role : "user",
      text: typeof message?.text === "string" ? message.text.trim().slice(0, 5000) : "",
      at:
        typeof message?.at === "string" && !Number.isNaN(Date.parse(message.at))
          ? message.at
          : new Date().toISOString(),
    }))
    .filter((message) => message.text);
}

function normalizeSummaryLines(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((line) => (typeof line === "string" ? line.trim().replace(/\s+/g, " ") : ""))
    .filter(Boolean)
    .slice(0, 5);
}

function extractResponseOutputText(payload) {
  if (typeof payload?.output_text === "string") return payload.output_text;

  const chunks = [];
  for (const item of payload?.output || []) {
    for (const content of item?.content || []) {
      if (typeof content?.text === "string") chunks.push(content.text);
    }
  }
  return chunks.join("").trim();
}

function supportsReasoningEffort(model) {
  return /^gpt-5/i.test(String(model)) || /^o\d/i.test(String(model));
}

function isRecoverableOpenAiModelError(error) {
  return [400, 404].includes(error.openAiStatus);
}

function uniqueNonEmpty(values) {
  return [...new Set(values.map((value) => String(value || "").trim()).filter(Boolean))];
}

function googleRedirectUri(req) {
  return process.env.GOOGLE_REDIRECT_URI || `${requestOrigin(req)}/api/auth/google/callback`;
}

function canonicalRedirectUrl(req, url) {
  const canonicalHost = normalizeHost(process.env.CANONICAL_HOST);
  if (!canonicalHost) return "";

  const requestHost = normalizeHost(firstHeaderValue(req.headers["x-forwarded-host"]) || req.headers.host);
  if (requestHost !== `www.${canonicalHost}`) return "";

  const protocol = firstHeaderValue(req.headers["x-forwarded-proto"]) || (isSecureRequest(req) ? "https" : "http");
  const destination = new URL(`${protocol}://${canonicalHost}`);
  destination.pathname = url.pathname;
  destination.search = url.search;
  return destination.toString();
}

function requestOrigin(req) {
  const forwardedProto = firstHeaderValue(req.headers["x-forwarded-proto"]);
  const forwardedHost = firstHeaderValue(req.headers["x-forwarded-host"]);
  const protocol = forwardedProto || (isSecureRequest(req) ? "https" : "http");
  const host = forwardedHost || req.headers.host || `127.0.0.1:${port}`;
  return `${protocol}://${host}`;
}

function firstHeaderValue(value) {
  if (Array.isArray(value)) return value[0];
  return typeof value === "string" ? value.split(",")[0].trim() : "";
}

function normalizeHost(value = "") {
  return String(value).trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
}

function redirectWithAuthMessage(req, res, message) {
  const destination = new URL("/", requestOrigin(req));
  destination.searchParams.set("authMessage", message);
  res.writeHead(302, {
    Location: `${destination.pathname}${destination.search}`,
    "Set-Cookie": [clearCookie("google_oauth_state", req), clearCookie("google_oauth_nonce", req)],
  });
  res.end();
}

function parseBase64UrlJson(value) {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}

function serveStatic(pathname, res, isHead) {
  const safePath = path
    .normalize(decodeURIComponent(pathname))
    .replace(/^(\.\.[/\\])+/, "")
    .replace(/^[/\\]/, "");
  const requestedPath = safePath || "index.html";
  let filePath = path.join(__dirname, requestedPath);

  if (!filePath.startsWith(__dirname)) {
    sendText(res, 403, "Forbidden");
    return;
  }

  // The app root also holds the server source, .env files and the default JSON
  // database (data/), so only the browser's own files are ever served.
  if (!isPublicStaticPath(requestedPath) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(__dirname, "index.html");
  }

  const extension = path.extname(filePath);
  const contentType = mimeTypes[extension] || "application/octet-stream";
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=0, s-maxage=300",
  });
  if (isHead) {
    res.end();
  } else {
    res.end(body);
  }
}

function isPublicStaticPath(relativePath) {
  const normalized = relativePath.split(path.sep).join("/");
  return publicStaticFiles.has(normalized) || normalized.startsWith("assets/");
}

async function readJson(req) {
  const body = await readBody(req, maxJsonBytes);
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch {
    const error = new Error("Expected a JSON body.");
    error.status = 400;
    throw error;
  }
}

function readBody(req, maxBytes = maxJsonBytes) {
  return new Promise((resolve, reject) => {
    let body = "";
    let bytes = 0;
    let settled = false;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) {
        settled = true;
        const error = new Error("Request body is too large.");
        error.status = 413;
        reject(error);
        return;
      }
      body += chunk;
    });
    req.on("end", () => {
      if (!settled) resolve(body);
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function sendText(res, status, text) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}
