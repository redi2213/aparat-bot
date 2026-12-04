// worker/telegram/batch.js
//
// Batching + auto-start + parallel/queue for incoming downloads.
//
// Every recognised file/link (forward, t.me link, direct URL) is stored as
// its OWN pending KV key (so several files arriving at the same moment never
// overwrite each other), then:
//   - an ack message with [start all] [cancel] buttons is shown;
//   - every file auto-starts AUTO_START_SECONDS after ITS OWN arrival (no
//     timer reset); files arriving at the same moment are started together;
//   - at most MAX_PARALLEL runs are active on GitHub at once; the rest wait in
//     a KV queue and are started as soon as a job reports it finished
//     (drainQueue via /internal/history-add), with the minute cron as backup.
//
// A single pending file can still be opened in the old options menu
// (zip / rename / storage) with the "settings" button; batches use defaults.

import { sendMessage, sendMessageGetId, editMessageText, answerCallbackQuery } from "./client.js";
import { clearSession } from "../state/session.js";
import { createSession } from "../state/session.js";
import { isAdmin, checkQuota } from "../state/users.js";
import { countActiveRuns } from "../github/dispatch.js";
import { jobOptionsSummaryText, jobOptionsKeyboard } from "./menus.js";
import { startJob } from "./handlers.js";

export const AUTO_START_SECONDS = 15; // default; each user can change it in Settings
const IN_REQUEST_TIMER_MAX = 25; // waitUntil only lives ~30s after the response; longer waits are left to the cron
export const MAX_PARALLEL = 3;

const PENDING_TTL = 3600;
const QUEUE_TTL = 6 * 3600;
const FLAG_KEY = "work:flag";
const LAST_DISPATCH_KEY = "work:lastdispatch";
const IDLE_GRACE_MS = 30000; // a just-dispatched run may not show up as active yet
const DONE_CHUNK_CHARS = 3000;
const BURST_WINDOW_MS = 1500;
const NO_KB = { inline_keyboard: [] };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = () => String(Date.now()).padStart(13, "0");
const rand = () => Math.random().toString(36).slice(2, 8);

const pendingPrefix = (userId) => `pending:${userId}:`;
const donePrefix = (userId) => `done:${userId}:`;

async function setFlag(env) {
  await env.STATE.put(FLAG_KEY, "1", { expirationTtl: QUEUE_TTL });
}

async function listPending(env, userId) {
  const res = await env.STATE.list({ prefix: pendingPrefix(userId) });
  return res.keys.map((k) => k.name).sort();
}

function ackText(n, sec) {
  return (
    `📥 ${n} مورد در انتظار شروع\n` +
    (sec > 0
      ? `⏱ هر فایل ${sec} ثانیه بعد از رسیدنش خودکار شروع می‌شه.\n`
      : "⏱ شروع خودکار خاموشه؛ با دکمه‌ی «شروع» شروعش کنید.\n") +
    "فایل‌های بعدی رو هم می‌تونید بفرستید."
  );
}

function ackKeyboard(n) {
  const rows = [
    [
      { text: n > 1 ? `🚀 شروع همه (${n})` : "🚀 شروع", callback_data: "batch_start" },
      { text: "❌ لغو", callback_data: "batch_cancel" },
    ],
  ];
  if (n === 1) rows.push([{ text: "⚙️ تنظیمات (zip / نام / ذخیره)", callback_data: "batch_opts" }]);
  return { inline_keyboard: rows };
}

/**
 * Stores one file/link as pending, shows the ack message and arms ITS OWN
 * auto-start timer (no reset when more files arrive). `item` is a
 * session-shaped object (source, link, ...).
 */
export async function addPending(env, userId, chatId, item, ctx) {
  const { stage, ...clean } = item;
  const sec = await getAutoStartSeconds(env, userId);
  const key = `${pendingPrefix(userId)}${stamp()}:${rand()}`;
  const value = { ...clean, chatId, dueAt: sec > 0 ? Date.now() + sec * 1000 : null };
  await env.STATE.put(key, JSON.stringify(value), { expirationTtl: PENDING_TTL });
  await setFlag(env);

  const n = (await listPending(env, userId)).length;
  const ackId = await sendMessageGetId(env, chatId, ackText(n, sec), ackKeyboard(n));
  if (ackId) {
    // Remember the ack so it can be edited when this item starts.
    await env.STATE.put(key, JSON.stringify({ ...value, ackId }), { expirationTtl: PENDING_TTL });
  }

  // Short waits run right here; longer ones (and lost timers) are picked up
  // by the minute cron through `dueAt`.
  if (sec > 0 && sec <= IN_REQUEST_TIMER_MAX) {
    const timer = autoStart(env, userId, chatId, key, sec, ctx);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(timer);
    else await timer;
  }
}

const tsOf = (key) => Number(key.split(":")[2]);

async function autoStart(env, userId, chatId, myKey, sec, ctx) {
  await sleep(sec * 1000);
  const keys = await listPending(env, userId);
  if (!keys.includes(myKey)) return; // already started or cancelled
  // Start this file plus any that arrived at (almost) the same moment, so a
  // burst of simultaneous files is dispatched together under the parallel cap.
  // Files that arrived later keep their own timers.
  const cutoff = Date.now() - sec * 1000 + BURST_WINDOW_MS;
  const due = keys.filter((k) => tsOf(k) <= cutoff || k === myKey);
  await startPending(env, userId, chatId, ctx, due);
}

/** Claims the given pending keys (default: all) and starts/queues them. */
async function startPending(env, userId, chatId, ctx, onlyKeys) {
  const keys = onlyKeys || (await listPending(env, userId));
  const raws = await Promise.all(keys.map((k) => env.STATE.get(k)));
  await Promise.all(keys.map((k) => env.STATE.delete(k)));

  const items = [];
  for (const raw of raws) {
    if (!raw) continue;
    try {
      items.push(JSON.parse(raw));
    } catch {
      // skip corrupt entry
    }
  }
  if (!items.length) return;

  await Promise.all(
    items
      .filter((it) => it.ackId)
      .map((it) => editMessageText(env, chatId, it.ackId, "🚀 در حال ارسال...", NO_KB))
  );
  await dispatchItems(env, userId, chatId, items, ctx);
}

function toSession(item) {
  const { chatId, ackId, ...rest } = item;
  return { rename: false, customName: null, zip: false, storage: "external", stage: "confirmed", ...rest };
}

async function enqueue(env, userId, chatId, session) {
  const key = `q:${stamp()}:${rand()}`;
  await env.STATE.put(key, JSON.stringify({ userId, chatId, session }), { expirationTtl: QUEUE_TTL });
  await setFlag(env);
}

async function startSafe(env, userId, chatId, session, ctx) {
  try {
    await env.STATE.put(LAST_DISPATCH_KEY, String(Date.now()), { expirationTtl: 600 });
    await startJob(env, userId, chatId, null, session, ctx, { keepSession: true });
  } catch (err) {
    console.error("startJob failed:", err);
  }
}

async function dispatchItems(env, userId, chatId, items, ctx) {
  const admin = isAdmin(userId, env);
  let free = MAX_PARALLEL - (await countActiveRuns(env));
  let queued = 0;
  let rejected = 0;

  const toStart = [];
  for (const item of items) {
    const session = toSession(item);
    const quota = await checkQuota(env, userId, "external", session.knownSize || session.expectedSize || null, admin);
    if (!quota.allowed) {
      rejected++;
      continue;
    }
    if (free > 0) {
      free--;
      toStart.push(session);
    } else {
      await enqueue(env, userId, chatId, session);
      queued++;
    }
  }

  // All free slots are dispatched at the same time; the run lookup (cancel
  // button) happens in the background and never delays the dispatch.
  await Promise.all(toStart.map((session) => startSafe(env, userId, chatId, session, ctx)));

  if (queued) {
    await sendMessage(
      env,
      chatId,
      `⏳ ${queued} مورد تو صف موند (حداکثر ${MAX_PARALLEL} کار هم‌زمان). با آزاد شدن ظرفیت خودکار شروع می‌شه.`
    );
  }
  if (rejected) {
    await sendMessage(env, chatId, `❌ ${rejected} مورد به‌خاطر سهمیه‌ی ناکافی ارسال نشد.`);
  }
}

/** Callbacks of the ack message: batch_start / batch_cancel / batch_opts. */
export async function handleBatchCallback(env, callback, userId, chatId, messageId, data, ctx) {
  const keys = await listPending(env, userId);

  if (!keys.length) {
    await answerCallbackQuery(env, callback.id, "این دسته قبلاً شروع یا لغو شده", true);
    await editMessageText(env, chatId, messageId, "ℹ️ این دسته دیگه فعال نیست.", NO_KB);
    return;
  }

  if (data === "batch_cancel") {
    await Promise.all(keys.map((k) => env.STATE.delete(k)));
    await answerCallbackQuery(env, callback.id);
    await editMessageText(env, chatId, messageId, "❌ لغو شد.", NO_KB);
    return;
  }

  if (data === "batch_opts") {
    if (keys.length !== 1) {
      await answerCallbackQuery(env, callback.id, "تنظیمات فقط وقتی یک مورد در انتظاره در دسترسه", true);
      return;
    }
    const raw = await env.STATE.get(keys[0]);
    await env.STATE.delete(keys[0]);
    if (!raw) {
      await answerCallbackQuery(env, callback.id, "این مورد دیگه موجود نیست", true);
      return;
    }
    const { chatId: _ignored, ackId: _ack, ...item } = JSON.parse(raw);
    const session = await createSession(env, userId, { ...item, stage: "menu" });
    await answerCallbackQuery(env, callback.id);
    await editMessageText(env, chatId, messageId, jobOptionsSummaryText(session), jobOptionsKeyboard(session));
    return;
  }

  // batch_start
  await answerCallbackQuery(env, callback.id);
  await editMessageText(env, chatId, messageId, "🚀 در حال ارسال...", NO_KB);
  const work = startPending(env, userId, chatId, ctx);
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
  else await work;
}

/**
 * Starts queued items (oldest first) while fewer than MAX_PARALLEL runs are
 * active, all of them at the same time. Called by the minute cron and, with
 * `finishing: 1`, right when a running job reports it is done (its own run is
 * still "in progress" at that moment, so it is not counted).
 */
export async function drainQueue(env, ctx, { finishing = 0 } = {}) {
  const q = await env.STATE.list({ prefix: "q:", limit: 50 });
  if (!q.keys.length) return 0;
  const free = MAX_PARALLEL - Math.max(0, (await countActiveRuns(env)) - finishing);
  if (free <= 0) return 0;

  const jobs = [];
  for (const { name } of q.keys) {
    if (jobs.length >= free) break;
    const raw = await env.STATE.get(name);
    await env.STATE.delete(name);
    if (!raw) continue;
    try {
      jobs.push(JSON.parse(raw));
    } catch {
      // skip corrupt entry
    }
  }
  await Promise.all(jobs.map((job) => startSafe(env, job.userId, job.chatId, job.session, ctx)));
  return jobs.length;
}

const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * A job finished successfully (called from /internal/history-add): remember
 * its link for the combined "copy all links" message, start the next queued
 * item, and - when nothing else is running - send the combined message.
 */
export async function onJobFinished(env, ctx, userId, fileName, link) {
  if (link) {
    const key = `${donePrefix(userId)}${stamp()}:${rand()}`;
    await env.STATE.put(key, JSON.stringify({ name: fileName || null, link }), { expirationTtl: PENDING_TTL });
    await setFlag(env);
  }
  const started = await drainQueue(env, ctx, { finishing: 1 });
  if (!started) await flushDone(env, userId, { finishing: 1 });
}

/**
 * Sends ONE message with all links finished since the last flush (only when
 * there are 2+), once nothing is running/queued/pending any more. The links
 * sit in a <pre> block (one tap copies the whole block); a copy button is
 * added too when they fit Telegram's 256-char copy_text limit.
 */
export async function flushDone(env, userId, { finishing = 0 } = {}) {
  const res = await env.STATE.list({ prefix: donePrefix(userId) });
  const keys = res.keys.map((k) => k.name).sort();
  if (!keys.length) return;

  if ((await env.STATE.list({ prefix: "q:", limit: 1 })).keys.length) return;
  if ((await env.STATE.list({ prefix: pendingPrefix(userId), limit: 1 })).keys.length) return;
  const last = Number(await env.STATE.get(LAST_DISPATCH_KEY)) || 0;
  if (Date.now() - last < IDLE_GRACE_MS) return;
  if (Math.max(0, (await countActiveRuns(env)) - finishing) > 0) return;

  const raws = await Promise.all(keys.map((k) => env.STATE.get(k)));
  await Promise.all(keys.map((k) => env.STATE.delete(k)));
  const items = [];
  for (const raw of raws) {
    if (!raw) continue;
    try {
      items.push(JSON.parse(raw));
    } catch {
      // skip corrupt entry
    }
  }
  if (items.length < 2) return;

  const chunks = [];
  let cur = [];
  let len = 0;
  for (const it of items) {
    if (cur.length && len + it.link.length > DONE_CHUNK_CHARS) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(it);
    len += it.link.length + 1;
  }
  if (cur.length) chunks.push(cur);

  for (let i = 0; i < chunks.length; i++) {
    const part = chunks[i];
    const joined = part.map((it) => it.link).join("\n");
    const head = `✅ ${items.length} فایل آماده شد` + (chunks.length > 1 ? ` (بخش ${i + 1}/${chunks.length})` : "");
    const text = `${head}\n\n<pre>${escapeHtml(joined)}</pre>`;
    const markup =
      joined.length <= 256
        ? { inline_keyboard: [[{ text: "📋 کپی همه لینک‌ها", copy_text: { text: joined } }]] }
        : undefined;
    await sendMessage(env, Number(userId), text, markup, "HTML");
  }
}

/**
 * Minute cron: (1) flush pending batches whose auto-start timer got lost,
 * (2) start queued items while fewer than MAX_PARALLEL runs are active.
 */
export async function runScheduled(env, ctx) {
  if (!(await env.STATE.get(FLAG_KEY))) return;

  // 1. pending items whose auto-start time has come (long waits, lost timers)
  const pend = await env.STATE.list({ prefix: "pending:" });
  const dueByUser = new Map(); // userId -> { chatId, keys: [] }
  const now = Date.now();
  for (const { name } of pend.keys) {
    const raw = await env.STATE.get(name);
    if (!raw) continue;
    let v;
    try {
      v = JSON.parse(raw);
    } catch {
      continue;
    }
    const overdue = v.dueAt ? v.dueAt <= now : false;
    if (!overdue) continue;
    const uid = name.split(":")[1]; // pending:<userId>:<ts>:<rand>
    if (!dueByUser.has(uid)) dueByUser.set(uid, { chatId: v.chatId, keys: [] });
    dueByUser.get(uid).keys.push(name);
  }
  for (const [uid, { chatId, keys }] of dueByUser) {
    if (chatId) await startPending(env, Number(uid), chatId, ctx, keys.sort());
  }

  // 2. queue
  await drainQueue(env, ctx);

  // 2b. combined link messages whose batch is finished (failed/cancelled jobs, missed hook)
  const doneList = await env.STATE.list({ prefix: "done:" });
  const doneUsers = new Set(doneList.keys.map((k) => k.name.split(":")[1]));
  for (const uid of doneUsers) await flushDone(env, uid);

  // 3. nothing left to watch -> stop the cron from doing list calls
  const restQ = await env.STATE.list({ prefix: "q:", limit: 1 });
  const restP = await env.STATE.list({ prefix: "pending:", limit: 1 });
  const restD = await env.STATE.list({ prefix: "done:", limit: 1 });
  if (!restQ.keys.length && !restP.keys.length && !restD.keys.length) await env.STATE.delete(FLAG_KEY);
}

// ---------------------------------------------------------------------------
// Per-user "auto-start after N seconds" setting (Settings > ⏱ شروع خودکار)

const AUTOSTART_PRESETS = [5, 10, 15, 30, 60];
const AUTOSTART_MAX = 3600;
const autoStartKey = (userId) => `autostart:${userId}`;

/** Seconds before a received file starts by itself; 0 = off. */
export async function getAutoStartSeconds(env, userId) {
  const raw = await env.STATE.get(autoStartKey(userId));
  if (raw === null || raw === undefined) return AUTO_START_SECONDS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : AUTO_START_SECONDS;
}

function autoStartMenuText(sec) {
  return (
    "⏱ شروع خودکار\n\n" +
    `الان: ${sec > 0 ? sec + " ثانیه" : "خاموش"}\n` +
    "هر فایل بعد از این مدت از لحظه‌ی رسیدنش خودکار شروع می‌شه.\n" +
    `(بیشتر از ${IN_REQUEST_TIMER_MAX} ثانیه ممکنه تا ۱ دقیقه دیرتر شروع بشه.)`
  );
}

function autoStartMenuKeyboard(sec) {
  const presets = AUTOSTART_PRESETS.map((n) => ({
    text: `${n === sec ? "✅ " : ""}${n}`,
    callback_data: `autosec_${n}`,
  }));
  return {
    inline_keyboard: [
      presets,
      [
        { text: "✏️ عدد دلخواه", callback_data: "autosec_custom" },
        { text: `${sec === 0 ? "✅ " : ""}⛔ خاموش`, callback_data: "autosec_0" },
      ],
      [{ text: "🔙 بازگشت", callback_data: "menu_settings" }],
    ],
  };
}

async function showAutoStartMenu(env, userId, chatId, messageId) {
  const sec = await getAutoStartSeconds(env, userId);
  await editMessageText(env, chatId, messageId, autoStartMenuText(sec), autoStartMenuKeyboard(sec));
}

/** Callbacks: settings_autostart, autosec_<n>, autosec_custom. */
export async function handleAutoStartCallback(env, callback, userId, chatId, messageId, data) {
  if (data === "settings_autostart") {
    await answerCallbackQuery(env, callback.id);
    await showAutoStartMenu(env, userId, chatId, messageId);
    return;
  }

  if (data === "autosec_custom") {
    await createSession(env, userId, { source: "admin_flow", link: "", stage: "awaiting_autostart" });
    await answerCallbackQuery(env, callback.id);
    await editMessageText(
      env,
      chatId,
      messageId,
      `✏️ تعداد ثانیه رو بفرستید (۰ تا ${AUTOSTART_MAX}). ۰ یعنی خاموش.`,
      { inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "settings_autostart" }]] }
    );
    return;
  }

  const n = Number(data.replace("autosec_", ""));
  if (!Number.isInteger(n) || n < 0 || n > AUTOSTART_MAX) {
    await answerCallbackQuery(env, callback.id);
    return;
  }
  await env.STATE.put(autoStartKey(userId), String(n));
  await clearSession(env, userId);
  await answerCallbackQuery(env, callback.id, n > 0 ? `✅ ${n} ثانیه` : "✅ خاموش شد");
  await showAutoStartMenu(env, userId, chatId, messageId);
}

/** Plain-text reply while stage === "awaiting_autostart". */
export async function handleAutoStartReply(env, userId, chatId, text) {
  const ascii = text
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .trim();
  const n = /^\d+$/.test(ascii) ? Number(ascii) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > AUTOSTART_MAX) {
    await sendMessage(env, chatId, `❌ یه عدد بین ۰ تا ${AUTOSTART_MAX} بفرستید (۰ = خاموش).`);
    return;
  }
  await env.STATE.put(autoStartKey(userId), String(n));
  await clearSession(env, userId);
  const sec = n;
  await sendMessage(env, chatId, autoStartMenuText(sec), autoStartMenuKeyboard(sec));
}
