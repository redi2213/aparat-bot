// worker/telegram/batch.js
//
// Batching + auto-start + parallel/queue for incoming downloads.
//
// Every recognised file/link (forward, t.me link, direct URL) is stored as
// its OWN pending KV key (so several files arriving at the same moment never
// overwrite each other), then:
//   - an ack message with [start all] [cancel] buttons is shown;
//   - after AUTO_START_SECONDS without a newer arrival, everything pending
//     starts automatically (each new file resets the timer);
//   - at most MAX_PARALLEL runs are active on GitHub at once; the rest wait in
//     a KV queue and are started by the minute cron (runScheduled).
//
// A single pending file can still be opened in the old options menu
// (zip / rename / storage) with the "settings" button; batches use defaults.

import { sendMessage, sendMessageGetId, editMessageText, answerCallbackQuery } from "./client.js";
import { createSession } from "../state/session.js";
import { isAdmin, checkQuota } from "../state/users.js";
import { countActiveRuns } from "../github/dispatch.js";
import { jobOptionsSummaryText, jobOptionsKeyboard } from "./menus.js";
import { startJob } from "./handlers.js";

export const AUTO_START_SECONDS = 15;
export const MAX_PARALLEL = 3;

const PENDING_TTL = 3600;
const QUEUE_TTL = 6 * 3600;
const FLAG_KEY = "work:flag";
const STALE_PENDING_MS = 40 * 1000;
const NO_KB = { inline_keyboard: [] };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = () => String(Date.now()).padStart(13, "0");
const rand = () => Math.random().toString(36).slice(2, 8);

const pendingPrefix = (userId) => `pending:${userId}:`;

async function setFlag(env) {
  await env.STATE.put(FLAG_KEY, "1", { expirationTtl: QUEUE_TTL });
}

async function listPending(env, userId) {
  const res = await env.STATE.list({ prefix: pendingPrefix(userId) });
  return res.keys.map((k) => k.name).sort();
}

function ackText(n) {
  return (
    `📥 ${n} مورد در انتظار شروع\n` +
    `⏱ اگه تا ${AUTO_START_SECONDS} ثانیه کاری نکنید، خودکار شروع می‌شه.\n` +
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
 * Stores one file/link as pending, shows the ack message and arms the
 * auto-start timer. `item` is a session-shaped object (source, link, ...).
 */
export async function addPending(env, userId, chatId, item, ctx) {
  const { stage, ...clean } = item;
  const key = `${pendingPrefix(userId)}${stamp()}:${rand()}`;
  await env.STATE.put(key, JSON.stringify({ ...clean, chatId }), { expirationTtl: PENDING_TTL });
  await setFlag(env);

  const n = (await listPending(env, userId)).length;
  const ackId = await sendMessageGetId(env, chatId, ackText(n), ackKeyboard(n));

  // Retire the previous ack of this batch so only the newest one has buttons.
  const lastKey = `batchmsg:${userId}`;
  const prev = await env.STATE.get(lastKey);
  if (prev && ackId) {
    await editMessageText(env, chatId, Number(prev), "📥 به دسته اضافه شد.", NO_KB);
  }
  if (ackId) await env.STATE.put(lastKey, String(ackId), { expirationTtl: PENDING_TTL });

  const timer = autoStart(env, userId, chatId, key, ackId, ctx);
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(timer);
  else await timer;
}

async function autoStart(env, userId, chatId, myKey, ackId, ctx) {
  await sleep(AUTO_START_SECONDS * 1000);
  const keys = await listPending(env, userId);
  if (!keys.length) return; // already started or cancelled
  // A newer arrival owns the (reset) timer — let it start the batch.
  if (keys[keys.length - 1] !== myKey) return;
  await startPending(env, userId, chatId, ctx, ackId);
}

/** Claims every pending item of the user and starts/queues them. */
async function startPending(env, userId, chatId, ctx, ackId) {
  const keys = await listPending(env, userId);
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

  if (ackId) {
    await editMessageText(env, chatId, ackId, `🚀 ${items.length} مورد در حال ارسال...`, NO_KB);
  }
  await dispatchItems(env, userId, chatId, items, ctx);
}

function toSession(item) {
  const { chatId, ...rest } = item;
  return { rename: false, customName: null, zip: false, storage: "external", stage: "confirmed", ...rest };
}

async function enqueue(env, userId, chatId, session) {
  const key = `q:${stamp()}:${rand()}`;
  await env.STATE.put(key, JSON.stringify({ userId, chatId, session }), { expirationTtl: QUEUE_TTL });
  await setFlag(env);
}

async function dispatchItems(env, userId, chatId, items, ctx) {
  const admin = isAdmin(userId, env);
  let free = MAX_PARALLEL - (await countActiveRuns(env));
  let queued = 0;
  let rejected = 0;

  for (const item of items) {
    const session = toSession(item);
    const quota = await checkQuota(env, userId, "external", session.knownSize || session.expectedSize || null, admin);
    if (!quota.allowed) {
      rejected++;
      continue;
    }
    if (free > 0) {
      free--;
      // Sequential + awaited run lookup so each job's run id is matched correctly.
      await startJob(env, userId, chatId, null, session, ctx, { keepSession: true, awaitLocate: true });
    } else {
      await enqueue(env, userId, chatId, session);
      queued++;
    }
  }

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
    const { chatId: _ignored, ...item } = JSON.parse(raw);
    const session = await createSession(env, userId, { ...item, stage: "menu" });
    await answerCallbackQuery(env, callback.id);
    await editMessageText(env, chatId, messageId, jobOptionsSummaryText(session), jobOptionsKeyboard(session));
    return;
  }

  // batch_start
  await answerCallbackQuery(env, callback.id);
  const work = startPending(env, userId, chatId, ctx, messageId);
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
  else await work;
}

/**
 * Minute cron: (1) flush pending batches whose auto-start timer got lost,
 * (2) start queued items while fewer than MAX_PARALLEL runs are active.
 */
export async function runScheduled(env, ctx) {
  if (!(await env.STATE.get(FLAG_KEY))) return;

  // 1. stale pending items
  const pend = await env.STATE.list({ prefix: "pending:" });
  const stale = new Set();
  for (const { name } of pend.keys) {
    const parts = name.split(":"); // pending:<userId>:<ts>:<rand>
    if (Date.now() - Number(parts[2]) > STALE_PENDING_MS) stale.add(parts[1]);
  }
  for (const uid of stale) {
    const keys = await listPending(env, uid);
    if (!keys.length) continue;
    const raw = await env.STATE.get(keys[0]);
    let chatId = null;
    try {
      chatId = raw ? JSON.parse(raw).chatId : null;
    } catch {
      // ignore
    }
    if (chatId) await startPending(env, Number(uid), chatId, ctx, null);
  }

  // 2. queue
  const q = await env.STATE.list({ prefix: "q:", limit: 50 });
  if (q.keys.length) {
    let free = MAX_PARALLEL - (await countActiveRuns(env));
    for (const { name } of q.keys) {
      if (free <= 0) break;
      const raw = await env.STATE.get(name);
      await env.STATE.delete(name);
      if (!raw) continue;
      let job;
      try {
        job = JSON.parse(raw);
      } catch {
        continue;
      }
      free--;
      await startJob(env, job.userId, job.chatId, null, job.session, ctx, { keepSession: true, awaitLocate: true });
    }
  }

  // 3. nothing left to watch -> stop the cron from doing list calls
  const restQ = await env.STATE.list({ prefix: "q:", limit: 1 });
  const restP = await env.STATE.list({ prefix: "pending:", limit: 1 });
  if (!restQ.keys.length && !restP.keys.length) await env.STATE.delete(FLAG_KEY);
}
