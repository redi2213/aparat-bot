// worker/download.js
//
// Download links for the (private) repo's Release files, served by the Worker.
//
//   GET|HEAD /dl/<tag>/<file name>?s=<signature>
//       The signature is the first 32 hex chars of HMAC-SHA256(INTERNAL_SECRET, "<tag>/<file name>"),
//       made by the Actions workflows (same secret) or by /app/sign. Without a valid signature
//       the file is not served. The file is streamed from the GitHub release (GH_TOKEN), Range works.
//
//   POST /app/sign   (Authorization: token <GitHub token of the owner>)  body {"items":[{"tag","name","repo"?}]}  (repo "yt-downloader": the app's own files)
//       Returns {"links":[...]} so the YT Bridge app can show working links for the bot's files.
//       The GitHub token is checked against GitHub itself: only the repo owner is accepted.

const OWNER = "redi2213";
const REPO = `${OWNER}/aparat-bot`;
// Second repo served under /dl/yt-downloader/... (files of the bot's YouTube downloads).
export const YT_REPO = `${OWNER}/yt-downloader`;
const UA = "aparat-bot-worker";
const enc = new TextEncoder();

// aparat-bot links sign "<tag>/<name>" (unchanged, old links keep working);
// other repos put the repo name inside the signed text.
async function sign(env, tag, name, repo = REPO) {
  const message = repo === REPO ? `${tag}/${name}` : `${repo}:${tag}/${name}`;
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(String(env.INTERNAL_SECRET || "")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signedLink(origin, env, tag, name) {
  return `${origin}/dl/${tag}/${encodeURIComponent(name)}?s=${await sign(env, tag, name)}`;
}

export async function signedYtLink(origin, env, tag, name) {
  return `${origin}/dl/yt-downloader/${tag}/${encodeURIComponent(name)}?s=${await sign(env, tag, name, YT_REPO)}`;
}

// The asset URL answers with a redirect to a temporary storage link: follow it by hand so the
// GitHub token is not sent along.
export async function fetchAsset(env, assetUrl, { method = "GET", range } = {}) {
  const first = await fetch(assetUrl, {
    headers: { Authorization: `token ${env.GH_TOKEN}`, "User-Agent": UA, Accept: "application/octet-stream" },
    redirect: "manual",
  });
  const location = first.headers.get("Location");
  if (first.status < 300 || first.status >= 400 || !location) return first;
  return fetch(location, { method, headers: range ? { Range: range } : {} });
}

export async function handleDownload(request, env) {
  const url = new URL(request.url);
  const yt = url.pathname.match(/^\/dl\/yt-downloader\/([^/]+)\/([^/]+)$/);
  const m = yt || url.pathname.match(/^\/dl\/([^/]+)\/(.+)$/);
  if (!m) return new Response("Not found", { status: 404 });
  const repo = yt ? YT_REPO : REPO;
  let tag, name;
  try {
    tag = decodeURIComponent(m[1]);
    name = decodeURIComponent(m[2]);
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const given = url.searchParams.get("s") || "";
  if (!env.INTERNAL_SECRET || !safeEqual(given, await sign(env, tag, name, repo))) {
    return new Response("Forbidden", { status: 403 });
  }

  const gh = { Authorization: `token ${env.GH_TOKEN}`, "User-Agent": UA, Accept: "application/vnd.github+json" };
  const rel = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { headers: gh });
  if (rel.status !== 200) return new Response("Not found", { status: 404 });
  const asset = ((await rel.json()).assets || []).find((a) => a.name === name);
  if (!asset) return new Response("Not found", { status: 404 });

  // Range (resume / seeking) goes to the real file.
  const upstream = await fetchAsset(env, asset.url, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    range: request.headers.get("Range"),
  });
  if (!upstream.ok) return new Response("Upstream error", { status: 502 });

  const out = new Headers();
  for (const k of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const v = upstream.headers.get(k);
    if (v) out.set(k, v);
  }
  out.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  out.set("Cache-Control", "private, no-store");
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export async function handleAppSign(request, env) {
  const m = (request.headers.get("Authorization") || "").match(/^(?:Bearer|token)\s+(\S+)$/i);
  if (!m) return new Response("Unauthorized", { status: 401 });
  const who = await fetch("https://api.github.com/user", {
    headers: { Authorization: `token ${m[1]}`, "User-Agent": UA, Accept: "application/vnd.github+json" },
  });
  if (who.status !== 200) return new Response("Unauthorized", { status: 401 });
  const login = String((await who.json()).login || "").toLowerCase();
  if (login !== OWNER) return new Response("Forbidden", { status: 403 });

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  const items = Array.isArray(body && body.items) ? body.items.slice(0, 200) : [];
  const origin = new URL(request.url).origin;
  const links = await Promise.all(items.map((it) =>
    (it.repo === "yt-downloader" ? signedYtLink : signedLink)(origin, env, String(it.tag), String(it.name))));
  return new Response(JSON.stringify({ links }), { headers: { "Content-Type": "application/json" } });
}
