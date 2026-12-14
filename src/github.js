// Reading public GitHub repos without an API token.
// Commit resolution uses git's smart-HTTP ref advertisement and file reads use
// raw.githubusercontent.com at the pinned commit (the cloud-switch scan takes one codeload tarball), so none of them
// touches the REST API rate limit.
// Only the crawler's topic search uses the REST API (optional GITHUB_TOKEN raises its limit).

const UA = "wizard-app-index (+https://apps.aiwizards.com)";
const MAX_FILE = 512 * 1024;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;

export function parseRepo(input) {
  if (!input || typeof input !== "string") return null;
  let s = input.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  s = s.replace(/^git@github\.com:/i, "").replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "");
  const parts = s.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!NAME.test(owner) || !NAME.test(repo) || repo === "." || repo === "..") return null;
  return { owner, repo, key: `github:${owner}/${repo}`.toLowerCase(), url: `https://github.com/${owner}/${repo}` };
}

// A renamed or transferred repo: github.com answers the old name with a 301 to the current one (git still serves
// the old name, so without this the index would list one app twice). No REST API call. Returns the current repo,
// or null when the name is current or GitHub did not say.
export async function currentName(r) {
  let res;
  try {
    res = await fetch(r.url, { method: "HEAD", redirect: "manual", headers: { "User-Agent": UA } });
  } catch {
    return null;
  }
  if (res.status !== 301 && res.status !== 308) return null;
  const to = parseRepo((res.headers.get("location") || "").split(/[?#]/)[0]);
  return to && to.key !== r.key ? to : null;
}

// Parse a git-upload-pack ref advertisement into {head, symref, refs}.
export function parseRefs(text) {
  const refs = {};
  let symref = null;
  for (const line of text.split("\n")) {
    const m = /([0-9a-f]{40}) ([^\0\s]+)(?:\0(.*))?/.exec(line);
    if (!m) continue;
    refs[m[2]] = m[1];
    if (m[3]) {
      const sr = /symref=HEAD:(\S+)/.exec(m[3]);
      if (sr) symref = sr[1];
    }
  }
  return { head: refs.HEAD ?? null, symref, refs };
}

// GitHub being busy or down (rate limit, server error, no answer) says nothing about the repo (#34):
// callers keep what they had and try again later instead of treating it as a broken or missing repo.
export const isTransientStatus = (status) => status === 403 || status === 408 || status === 429 || status >= 500;

export async function resolveCommit(r, ref) {
  let res;
  try {
    res = await fetch(`${r.url}.git/info/refs?service=git-upload-pack`, { headers: { "User-Agent": "git/2.45 " + UA } });
  } catch {
    return { error: "GitHub did not answer", transient: true };
  }
  if (res.status === 401 || res.status === 404) return { error: "repo not found or not public" };
  if (!res.ok) return { error: `GitHub returned ${res.status}`, ...(isTransientStatus(res.status) ? { transient: true } : {}) };
  const { head, symref, refs } = parseRefs(await res.text());
  if (ref) {
    const sha = refs[`refs/heads/${ref}`] ?? refs[`refs/tags/${ref}`];
    return sha ? { sha, ref } : { error: `ref ${ref} not found` };
  }
  if (!head) return { error: "repo is empty" };
  return { sha: head, ref: symref ? symref.replace(/^refs\/heads\//, "") : null };
}

export function safePath(p) {
  const s = String(p ?? "").replace(/^\.\//, "");
  if (!s || s.startsWith("/") || s.split("/").some((x) => x === ".." || x === "")) return null;
  return s;
}

// read(path) -> text, or null when the file is missing or too big. A read GitHub could not answer (429, 5xx, network)
// also gives null, so the checker sees "missing", but it is listed in read.transient and not cached (#34).
export function fileReader(r, sha) {
  const cache = new Map();
  const read = async (path) => {
    const p = safePath(path);
    if (!p) return null;
    if (cache.has(p)) return cache.get(p);
    let res;
    try {
      res = await fetch(`https://raw.githubusercontent.com/${r.owner}/${r.repo}/${sha}/${p.split("/").map(encodeURIComponent).join("/")}`, {
        headers: { "User-Agent": UA },
      });
    } catch {
      read.transient.push(`${p}: no answer`);
      return null;
    }
    if (isTransientStatus(res.status)) {
      read.transient.push(`${p}: ${res.status}`);
      return null;
    }
    let text = null;
    if (res.ok) {
      const len = Number(res.headers.get("content-length") || 0);
      if (len <= MAX_FILE) {
        text = await res.text();
        if (text.length > MAX_FILE) text = null;
      }
    }
    cache.set(p, text);
    return text;
  };
  read.transient = [];
  // The cloud-switch scan (DECISIONS #118) reads every source file: one tarball download from codeload (no REST API),
  // streamed, keeping only files filter(path) wants, at most SOURCE_FILES of them, each at most 2 MB.
  let sources;
  read.sources = (filter) => (sources ??= (async () => {
    let res;
    try {
      res = await fetch(`https://codeload.github.com/${r.owner}/${r.repo}/tar.gz/${sha}`, { headers: { "User-Agent": UA } });
    } catch {
      read.transient.push("source tarball: no answer");
      return null;
    }
    if (isTransientStatus(res.status)) read.transient.push(`source tarball: ${res.status}`);
    if (!res.ok || !res.body) return null;
    try {
      return await tarFiles(res.body.pipeThrough(new DecompressionStream("gzip")), filter);
    } catch {
      read.transient.push("source tarball: broken download");
      return null;
    }
  })());
  return read;
}

export const SOURCE_FILES = 1000;
const SOURCE_BYTES = 2_000_000;
const TAR_BYTES = 200_000_000;
// Stream a tar archive; returns [[path, text]] sorted by path for regular files filter(path) wants, with the archive's
// top directory (GitHub's owner-repo-sha/) stripped. Stops after maxFiles wanted files or TAR_BYTES read; the list then
// carries `truncated: true`, so the cloud rule fails instead of passing on part of the repo.
export async function tarFiles(stream, filter, maxFiles = SOURCE_FILES) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  const chunks = [];
  let have = 0, total = 0, over = false;
  const fill = async (n) => {
    while (have < n) {
      const { done, value } = await reader.read();
      if (done) return false;
      if ((total += value.length) > TAR_BYTES) return !(over = true);
      chunks.push(value);
      have += value.length;
    }
    return true;
  };
  const drop = (n, keep) => {
    const out = keep ? new Uint8Array(n) : null;
    for (let o = 0; o < n;) {
      const c = chunks[0], k = Math.min(c.length, n - o);
      out?.set(c.subarray(0, k), o);
      o += k;
      if (k === c.length) chunks.shift(); else chunks[0] = c.subarray(k);
    }
    have -= n;
    return out;
  };
  const skip = async (n) => {
    while (n > 0) {
      if (!have && !(await fill(1))) return false;
      const k = Math.min(n, have);
      drop(k);
      n -= k;
    }
    return true;
  };
  const out = [];
  let longName = null;
  while (out.length < maxFiles && (await fill(512))) {
    const h = drop(512, true);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => dec.decode(h.subarray(a, b)).replace(/\0[\s\S]*$/, "");
    const size = parseInt(str(124, 136).trim() || "0", 8) || 0;
    const padded = Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(h[156]);
    if (type === "x" || type === "L") {
      if (padded > 1_000_000 || !(await fill(padded))) break;
      const t = dec.decode(drop(padded, true).subarray(0, size));
      longName = type === "L" ? t.replace(/\0[\s\S]*$/, "") : (/(?:^|\n)\d+ path=([^\n]*)\n/.exec(t)?.[1] ?? null);
      continue;
    }
    const name = longName ?? (str(345, 500) ? `${str(345, 500)}/${str(0, 100)}` : str(0, 100));
    longName = null;
    const rel = name.split("/").slice(1).join("/");
    if ((type === "0" || type === "\0") && rel && size <= SOURCE_BYTES && filter(rel)) {
      if (!(await fill(padded))) break;
      out.push([rel, dec.decode(drop(padded, true).subarray(0, size))]);
    } else if (!(await skip(padded))) break;
  }
  reader.cancel().catch(() => {});
  const sorted = out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (over || out.length >= maxFiles) sorted.truncated = true;
  return sorted;
}

// One page of a topic search. Returns {total, items:[{full_name, archived, private}], incomplete}.
export async function searchTopic(query, page, token) {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=100&page=${page}`;
  const headers = { Accept: "application/vnd.github+json", "User-Agent": UA, "X-GitHub-Api-Version": "2022-11-28" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (res.status === 403 || res.status === 429) return { rateLimited: true };
  if (!res.ok) return { error: `search ${res.status}` };
  const d = await res.json();
  return { total: d.total_count ?? 0, items: d.items ?? [], incomplete: Boolean(d.incomplete_results) };
}
