// worker/youtube.js
//
// Admin-only YouTube downloads. The bot does not download anything itself: it runs
// download.yml of redi2213/yt-downloader (workflow_dispatch + job_id), and the minute
// cron follows the run and delivers the files of the release "run-<run_id>".
// The run itself edits the status message with live progress. Releases made for the bot get BOT_MARKER in their
// description; only those may ever be deleted by the bot.

import { sendMessage, editMessageText, answerCallbackQuery } from "./telegram/client.js";
import { backToMenuKeyboard } from "./telegram/menus.js";
import { isAdmin, recordUsage } from "./state/users.js";
import { addHistoryEntry } from "./state/history.js";
import { BOT_MARKER } from "./storage/detect.js";
import { YT_REPO, signedYtLink, fetchAsset } from "./download.js";

const API = `https://api.github.com/repos/${YT_REPO}`;
const WORKFLOW = "download.yml";
const FLAG_KEY = "ytactive";
const PREFIX = "ytjob:";
const JOB_TTL_SECONDS = 172800;
const FIND_LIMIT_MS = 10 * 60 * 1000;
const RUN_LIMIT_MS = 24 * 60 * 60 * 1000;
const TG_UPLOAD_LIMIT = 50 * 1000 * 1000; // Bot API limit for uploaded files
const QUALITIES = { "360": "360p", "480": "480p", "720": "720p", "1080": "1080p", audio: "فقط صدا" };
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** Returns { videoId } for a message holding a YouTube link (videoId null: not a single video), else null. */
export function findYoutubeLink(text) {
  for (const raw of String(text || "").match(/(?:https?:\/\/)?[^\s<>"]+/g) || []) {
    let u;
    try {
      u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
    let id = null;
    if (host === "youtu.be") id = u.pathname.split("/")[1];
    else if (host === "youtube.com" || host === "youtube-nocookie.com") {
      const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([^/]+)/);
      id = m ? m[1] : u.searchParams.get("v");
    } else continue;
    return { videoId: id && VIDEO_ID_RE.test(id) ? id : null };
  }
  return null;
}

export async function handleYoutubeLink(env, userId, chatId, link) {
  if (!isAdmin(userId, env)) {
    await sendMessage(env, chatId, "❌ دانلود یوتیوب فقط برای ادمین است.", backToMenuKeyboard());
    return;
  }
  if (!link.videoId) {
    await sendMessage(env, chatId, "❌ لینک یک ویدیوی یوتیوب را بفرستید (کانال و پلی‌لیست پشتیبانی نمی‌شود).", backToMenuKeyboard());
    return;
  }
  const button = (q) => ({ text: q === "audio" ? "🎵 فقط صدا" : `🎬 ${QUALITIES[q]}`, callback_data: `yt:${q}:${link.videoId}` });
  await sendMessage(env, chatId, `▶️ ویدیوی یوتیوب\nhttps://youtu.be/${link.videoId}\n\nکیفیت را انتخاب کنید:`, {
    inline_keyboard: [
      [button("360"), button("480")],
      [button("720"), button("1080")],
      [button("audio")],
      [{ text: "❌ انصراف", callback_data: "yt:x" }],
    ],
  });
}

export async function handleYoutubeCallback(env, callback, origin) {
  const userId = callback.from.id;
  const chatId = callback.message.chat.id;
  const messageId = callback.message.message_id;
  if (!isAdmin(userId, env)) {
    await answerCallbackQuery(env, callback.id, "❌ فقط ادمین", true);
    return;
  }
  const [kind, a, b] = callback.data.split(":");
  if (kind === "ytc") return cancelJob(env, callback, a);
  await answerCallbackQuery(env, callback.id);
  if (a === "x") {
    await editMessageText(env, chatId, messageId, "❌ لغو شد.", backToMenuKeyboard());
    return;
  }
  if (!Object.hasOwn(QUALITIES, a) || !VIDEO_ID_RE.test(b || "")) return;
  await startDownload(env, { userId, chatId, messageId, quality: a, videoId: b, origin });
}

async function startDownload(env, info) {
  const jobId = [...crypto.getRandomValues(new Uint8Array(6))].map((x) => x.toString(16).padStart(2, "0")).join("");
  const job = { ...info, jobId, createdAt: Date.now() };
  const audio = job.quality === "audio";
  const label = QUALITIES[job.quality];

  // Stored before the dispatch, so a started run can never be left unwatched.
  await saveJob(env, job);
  await env.STATE.put(FLAG_KEY, String(Date.now()));

  const res = await gh(env, `${API}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({
      ref: "main",
      inputs: {
        video_url: `https://www.youtube.com/watch?v=${job.videoId}`,
        format_id: audio ? "bestvideo+bestaudio" : `${job.quality}p`,
        audio_only: audio ? "true" : "false",
        job_id: jobId,
        storage: "github",
        progress: `${job.chatId}:${job.messageId}`,
        run_title: `Telegram ${audio ? "audio" : label} ${job.videoId}`,
      },
    }),
  });

  if (!res.ok) {
    await env.STATE.delete(PREFIX + jobId);
    await editMessageText(env, job.chatId, job.messageId, `❌ اجرای دانلود در گیت‌هاب ناموفق بود (${res.status}).`, backToMenuKeyboard());
    return;
  }
  await editMessageText(env, job.chatId, job.messageId, `✅ درخواست ارسال شد (${label}).\n⏳ در حال دانلود... بعد از اتمام فایل فرستاده می‌شود.`, {
    inline_keyboard: [[{ text: "⛔ لغو دانلود", callback_data: `ytc:${jobId}` }]],
  });
}

async function cancelJob(env, callback, jobId) {
  const job = await readJob(env, PREFIX + jobId);
  if (!job) {
    await answerCallbackQuery(env, callback.id, "❌ کار فعالی برای لغو پیدا نشد", true);
    return;
  }
  await answerCallbackQuery(env, callback.id, "⏳ در حال لغو...");
  job.cancelled = true;
  if (!job.runId) job.runId = findRun(await listRuns(env), job.jobId)?.id;
  if (job.runId) await cancelRun(env, job.runId);
  await saveJob(env, job);
  await editMessageText(env, callback.message.chat.id, callback.message.message_id, "⛔ لغو شد.", backToMenuKeyboard());
}

/** Minute cron. */
export async function pollYoutubeJobs(env) {
  const flag = await env.STATE.get(FLAG_KEY);
  if (!flag) return;
  const { keys } = await env.STATE.list({ prefix: PREFIX });
  if (!keys.length) {
    // A just-added key may not be listed yet, so wait before switching the cron work off.
    if (Date.now() - Number(flag) > 5 * 60 * 1000) await env.STATE.delete(FLAG_KEY);
    return;
  }
  let runs = null;
  for (const { name } of keys) {
    try {
      const job = await readJob(env, name);
      if (!job || (job.busyUntil || 0) > Date.now()) continue;
      if (!job.runId) {
        runs = runs || (await listRuns(env));
        const found = findRun(runs, job.jobId);
        if (!found) {
          if (Date.now() - job.createdAt > FIND_LIMIT_MS) {
            await finish(env, job, job.cancelled ? null : "❌ اجرای دانلود در گیت‌هاب پیدا نشد.");
          }
          continue;
        }
        job.runId = found.id;
        await saveJob(env, job);
      }
      await followRun(env, job);
    } catch (err) {
      console.error("youtube job error:", name, err);
    }
  }
}

async function followRun(env, job) {
  const res = await gh(env, `${API}/actions/runs/${job.runId}`);
  if (!res.ok) return;
  const run = await res.json();

  if (run.status !== "completed") {
    if (job.cancelled) await cancelRun(env, job.runId);
    else if (Date.now() - job.createdAt > RUN_LIMIT_MS) await finish(env, job, `❌ دانلود تمام نشد.\n${run.html_url}`);
    return;
  }

  const rel = await gh(env, `${API}/releases/tags/run-${job.runId}`);
  const release = rel.status === 200 ? await rel.json() : null;
  // Mark it as made by the bot (also for failed/cancelled runs that left a release behind).
  if (release && !(await markRelease(env, release))) return;

  if (run.conclusion !== "success") {
    const text = job.cancelled || run.conclusion === "cancelled" ? "⛔ دانلود یوتیوب لغو شد." : `❌ دانلود یوتیوب ناموفق بود.\n${run.html_url}`;
    // The run edits this message while downloading, so close it here.
    await editMessageText(env, job.chatId, job.messageId, job.cancelled ? "⛔ لغو شد." : "⛔ دانلود متوقف شد.", backToMenuKeyboard());
    await finish(env, job, job.cancelled ? null : text);
    return;
  }

  job.attempts = (job.attempts || 0) + 1;
  if (job.attempts > 4) {
    await finish(env, job, `❌ دانلود تمام شد ولی ارسال فایل ممکن نشد.\n${run.html_url}`);
    return;
  }
  if (!release || !(release.assets || []).length) {
    await saveJob(env, job);
    return;
  }
  job.busyUntil = Date.now() + 5 * 60 * 1000;
  await saveJob(env, job);

  await editMessageText(env, job.chatId, job.messageId, "📤 دانلود کامل شد؛ در حال ارسال...");
  for (const asset of release.assets) {
    await deliver(env, job, release.tag_name, asset);
  }
  await finish(env, job, null);
  await editMessageText(env, job.chatId, job.messageId, "✅ دانلود تمام شد.", backToMenuKeyboard());
}

async function markRelease(env, release) {
  if ((release.body || "").includes(BOT_MARKER)) return true;
  const res = await gh(env, `${API}/releases/${release.id}`, {
    method: "PATCH",
    body: JSON.stringify({ body: `${release.body || ""}\n${BOT_MARKER}\n` }),
  });
  return res.ok;
}

async function deliver(env, job, tag, asset) {
  const fileName = asset.label || asset.name;
  const link = await signedYtLink(job.origin, env, tag, asset.name);
  const markup = { inline_keyboard: [] };
  // Telegram caps copy_text at 256 characters; a cut link would be broken.
  if (link.length <= 256) markup.inline_keyboard.push([{ text: "📋 کپی لینک", copy_text: { text: link } }]);
  markup.inline_keyboard.push(...backToMenuKeyboard().inline_keyboard);

  // A second attempt means the first upload died midway: send only the link then.
  let uploaded = false;
  if (job.attempts === 1 && asset.size <= TG_UPLOAD_LIMIT) {
    uploaded = await uploadToTelegram(env, job.chatId, asset, fileName).catch((e) => {
      console.error("telegram upload error:", e);
      return false;
    });
  }
  const text = uploaded ? `🔗 ${link}` : `✅ ${fileName}\n📦 ${(asset.size / 1048576).toFixed(1)} MB\n\n🔗 ${link}`;
  const sent = await sendMessage(env, job.chatId, text, markup);
  if (!sent.ok) throw new Error("sendMessage failed");

  await addHistoryEntry(env, job.userId, { source: "youtube", fileName, fileSize: asset.size, link, storage: "github" });
  await recordUsage(env, job.userId, "external", asset.size, true);
}

/** Streams the asset into a multipart upload, without holding the file in memory. */
async function uploadToTelegram(env, chatId, asset, fileName) {
  const ext = asset.name.split(".").pop().toLowerCase();
  const [method, field] = ["mp3", "m4a"].includes(ext)
    ? ["sendAudio", "audio"]
    : ext === "mp4"
      ? ["sendVideo", "video"]
      : ["sendDocument", "document"];

  const file = await fetchAsset(env, asset.url);
  if (!file.ok) return false;

  const boundary = `----bot${crypto.randomUUID()}`;
  const enc = new TextEncoder();
  const safeName = fileName.replace(/["\r\n]/g, "_");
  const head = enc.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safeName}"\r\n` +
      "Content-Type: application/octet-stream\r\n\r\n"
  );
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const { readable, writable } = new FixedLengthStream(head.length + asset.size + tail.length);

  const write = async (bytes) => {
    const writer = writable.getWriter();
    await writer.write(bytes);
    writer.releaseLock();
  };
  const pump = (async () => {
    await write(head);
    await file.body.pipeTo(writable, { preventClose: true });
    await write(tail);
    await writable.close();
  })().catch((e) => console.error("upload stream error:", e));

  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body: readable,
  });
  const data = await res.json().catch(() => null);
  if (!data || !data.ok) return false;
  await pump;
  return true;
}

async function finish(env, job, message) {
  await env.STATE.delete(PREFIX + job.jobId);
  if (message) await sendMessage(env, job.chatId, message, backToMenuKeyboard());
}

async function readJob(env, key) {
  const raw = await env.STATE.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function saveJob(env, job) {
  return env.STATE.put(PREFIX + job.jobId, JSON.stringify(job), { expirationTtl: JOB_TTL_SECONDS });
}

async function listRuns(env) {
  const res = await gh(env, `${API}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=100`);
  return res.ok ? (await res.json()).workflow_runs || [] : [];
}

function findRun(runs, jobId) {
  return runs.find((r) => String(r.display_title || "").includes(`[${jobId}]`));
}

function cancelRun(env, runId) {
  return gh(env, `${API}/actions/runs/${runId}/cancel`, { method: "POST" });
}

function gh(env, url, init = {}) {
  return fetch(url, {
    ...init,
    headers: { Authorization: `token ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "aparat-bot-worker" },
  });
}
