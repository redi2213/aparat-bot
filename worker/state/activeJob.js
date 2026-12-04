// worker/state/activeJob.js
//
// Tracks the "currently running" GitHub Actions job for a user, so the
// cancel button (shown on the progress message) can find the right
// workflow run to cancel. This is distinct from session.js (which is a
// pre-dispatch configuration scratchpad, cleared the moment dispatch
// happens) — an active job starts existing right as dispatch fires and
// only goes away when the job finishes or is cancelled.
//
// TTL is generous (2 hours) since large files can take a while; stale
// entries just mean a "cancel" click on a long-finished job harmlessly
// no-ops (cancelWorkflowRun against an already-completed run simply fails
// silently on GitHub's side).

const ACTIVE_JOB_TTL_SECONDS = 7200;

// One record per progress message (so several jobs of the same user can run
// at once and each progress message's cancel/retry buttons find their own
// job), plus a "latest job" record under the old per-user key for callers
// that don't know the message id.
function key(userId, messageId) {
  return messageId ? `active_job:${userId}:${messageId}` : `active_job:${userId}`;
}

function parse(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * @typedef {Object} ActiveJob
 * @property {"telegram_download"|"direct_url_download"} eventType
 * @property {number|null} runId   - filled in once the run is located; null while still searching
 * @property {number} messageId    - the progress message, so cancel can edit it
 * @property {number} startedAt    - epoch ms
 */

export async function setActiveJob(env, userId, job) {
  const value = JSON.stringify(job);
  const opts = { expirationTtl: ACTIVE_JOB_TTL_SECONDS };
  if (job.messageId) await env.STATE.put(key(userId, job.messageId), value, opts);
  await env.STATE.put(key(userId), value, opts);
}

export async function getActiveJob(env, userId, messageId) {
  if (messageId) {
    const own = parse(await env.STATE.get(key(userId, messageId)));
    if (own) return own;
    // Fall back to the "latest job" record only if it is this very message's job.
    const latest = parse(await env.STATE.get(key(userId)));
    return latest && latest.messageId === messageId ? latest : null;
  }
  return parse(await env.STATE.get(key(userId)));
}

export async function updateActiveJob(env, userId, patch, messageId) {
  const current = await getActiveJob(env, userId, messageId);
  if (!current) return null;
  const next = { ...current, ...patch };
  const value = JSON.stringify(next);
  const opts = { expirationTtl: ACTIVE_JOB_TTL_SECONDS };
  if (next.messageId) await env.STATE.put(key(userId, next.messageId), value, opts);
  const latest = parse(await env.STATE.get(key(userId)));
  if (latest && latest.messageId === next.messageId) await env.STATE.put(key(userId), value, opts);
  return next;
}

export async function clearActiveJob(env, userId, messageId) {
  if (messageId) await env.STATE.delete(key(userId, messageId));
  const latest = parse(await env.STATE.get(key(userId)));
  if (!messageId || (latest && latest.messageId === messageId)) await env.STATE.delete(key(userId));
}
