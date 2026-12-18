"use strict";
// Hand-written, no build step. Data: the JSON files written by the collector (see collector/).
const { ItemView, MarkdownRenderChild, Notice, Platform, Plugin, PluginSettingTab, Scope, Setting, addIcon, debounce, normalizePath, setIcon } = require("obsidian");

const VIEW_TYPE = "vault-dashboards-view";
const DEFAULTS = {
  dataFolder: "dashboards/data",
  collectorBinary: "vault-dashboards",
  nextNotesFolder: "",
  feedbackFolders: "",
  refreshIntervalSec: 60,
};
const MIN_REFRESH_SEC = 5;
const STALE_MS = 10 * 60 * 1000;
const NARROW_PX = 700;
const TONES = 5;
const MAX_COLUMNS = 62;

// Hexagon, open at the top and bottom: its two halves and the core draw an H.
// Drawn on a 24x24 grid; addIcon always uses a 100x100 viewBox, hence the scale.
const LOGO = "vault-hub-logo";
const LOGO_SVG = `<g transform="scale(4.16667)" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
<path d="M9 3.7 3.5 7v10L9 20.3M15 3.7 20.5 7v10L15 20.3M3.5 12h4.25M16.25 12h4.25"/>
<path d="m12 8.25 3.75 3.75L12 15.75 8.25 12z" fill="currentColor" stroke="none"/></g>`;

const SECTIONS = {
  overview: { label: "Vue d'ensemble", icon: "layout-dashboard" },
  ai: { label: "Usage IA", icon: "bot", slow: true },
  github: { label: "GitHub & Retours", icon: "github", slow: true },
  devices: { label: "Périphériques", icon: "monitor" },
  server: { label: "Serveur", icon: "server" },
};
const RANGES = { 7: "7 j", 14: "14 j", 30: "30 j", total: "Total" };
const METRICS = { output: "Tokens en sortie", input: "Tokens en entrée", cache: "Cache", replies: "Réponses" };
const GITHUB_TABS = { all: "Tout", prs: "PR", issues: "Issues", repos: "Dépôts", tasks: "Tâches", feedback: "Retours" };
const REPO_SORTS = { recent: "Récents", issues: "Issues", stars: "Étoiles" };
const GUEST_TABS = { all: "Tout", on: "Actifs", off: "Arrêtés" };
const TASK = /^(\s*[-*] \[)([ xX])\] (.+?)\r?$/; // start, mark, text
const MAX_VOLUME = 150;
const KEYS = [["1-5", "vues"], ["r", "actualiser"], ["/", "chercher"]];

// --- formatting ------------------------------------------------------------

const num = (n) => (typeof n === "number" ? n.toLocaleString("fr-CH") : "—");
const short = (n) =>
  typeof n === "number" ? new Intl.NumberFormat("fr-CH", { notation: "compact", maximumFractionDigits: 1 }).format(n) : "—";
const bytes = (n) => {
  if (typeof n !== "number") return "—";
  const [unit, size, digits] = n >= 1024 ** 4 ? ["To", 1024 ** 4, 2] : n >= 1024 ** 3 ? ["Go", 1024 ** 3, 1] : n >= 1024 ** 2 ? ["Mo", 1024 ** 2, 0] : ["Ko", 1024, 0];
  return `${(n / size).toLocaleString("fr-CH", { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${unit}`;
};
const percent = (r) => (Number.isFinite(r) ? `${Math.round(r * 100)} %` : "—");
const share = (r) => (r > 0 && r < 0.01 ? "< 1 %" : percent(r));
const degrees = (t) => (typeof t === "number" ? `${Math.round(t)} °C` : "—");
const plural = (n, one, many = `${one}s`) => `${num(n)} ${n > 1 ? many : one}`;
const join = (...parts) => parts.filter(Boolean).join(" · ");
const time = (iso) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? t : 0;
};
const when = (iso) =>
  time(iso) ? new Date(iso).toLocaleString("fr-CH", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
const ago = (iso) => {
  if (!time(iso)) return "—";
  const min = Math.max(0, Math.floor((Date.now() - time(iso)) / 60000));
  if (min < 1) return "à l'instant";
  if (min < 60) return `il y a ${min} min`;
  if (min < 1440) return `il y a ${Math.floor(min / 60)} h`;
  return `il y a ${Math.floor(min / 1440)} j`;
};
const duration = (s) => {
  if (typeof s !== "number") return "—";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d} j ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
};
const localDay = (daysAgo = 0) => {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const swissDay = (day) => day.split("-").reverse().join(".");
const fold = (s) => String(s ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Every word of the query must be present, in any order, ignoring accents. */
const matches = (query, ...fields) => {
  const text = fold(fields.join(" "));
  return fold(query).split(/\s+/).every((w) => text.includes(w));
};
const webUrl = (s) => {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
};

// --- data helpers (no DOM) -------------------------------------------------

const ok = (section) => !!section && !section.error;
const array = (v) => (Array.isArray(v) ? v : []);
const isLate = (fast) => !!fast && Date.now() - time(fast.updated_at) > STALE_MS;
const sum = (list, get) => list.reduce((n, x) => n + (get(x) || 0), 0);
const folders = (v) => (Array.isArray(v) ? v : String(v ?? "").split(",")).map((s) => String(s).trim()).filter(Boolean);
/** "Notes", "Notes/" and "/Notes" all mean the same folder. */
const inFolder = (path, folder) => path.startsWith(`${normalizePath(folder)}/`);

const metricOf = (r, metric) => (metric === "cache" ? (r.cache_read || 0) + (r.cache_write || 0) : r[metric] || 0);
const total = (rows, metric) => sum(rows, (r) => metricOf(r, metric));
/** Share of the prompt tokens that came from the cache. Input never includes the cached ones. */
const hitRatio = (rows) => {
  const read = sum(rows, (r) => r.cache_read);
  return read / (read + sum(rows, (r) => r.cache_write) + total(rows, "input"));
};
const perReply = (rows) => {
  const replies = total(rows, "replies");
  return replies ? Math.round(total(rows, "output") / replies) : undefined;
};

const aiSources = (slow) =>
  slow.flatMap((s) => (ok(s.ai) ? array(s.ai.sources).map((src) => ({ ...src, rows: array(src.rows), device: s.device, stale: s.ai.stale })) : []));
const aiRows = (slow) => aiSources(slow).flatMap((s) => s.rows);
const firstDay = (range) => (range === "total" ? "" : localDay(Number(range) - 1));
const since = (rows, from) => rows.filter((r) => r.day >= from);

/** Totals by a key, largest first: [key, value]. */
function ranking(rows, key, metric = "output") {
  const totals = new Map();
  for (const r of rows) totals.set(r[key], (totals.get(r[key]) ?? 0) + metricOf(r, metric));
  return [...totals].sort((a, b) => b[1] - a[1]);
}

/** A model keeps its tone whatever the period on screen: the order always comes from the last 7 days. */
const modelTones = (slow) => new Map(ranking(since(aiRows(slow), localDay(6)), "model").slice(0, TONES).map(([name], i) => [name, `vd-tone-${i}`]));

/** Equal groups of days up to today, oldest first. Long periods use wider groups, so the chart stays readable. */
function periods(rows, range) {
  let days = Number(range);
  if (!days) {
    const first = rows.reduce((min, r) => (r.day < min ? r.day : min), localDay());
    days = Math.max(1, Math.round((Date.parse(localDay()) - Date.parse(first)) / 86400000) + 1) || 1;
  }
  const size = Math.ceil(days / MAX_COLUMNS);
  const out = [];
  for (let end = 0; end < days; end += size) out.unshift({ from: localDay(Math.min(end + size, days) - 1), to: localDay(end) });
  return { size, list: out };
}
const inPeriod = (rows, p) => rows.filter((r) => r.day >= p.from && r.day <= p.to);
const daily = (rows, metric, days) => periods(rows, days).list.map((p) => total(inPeriod(rows, p), metric));

/** Totals per project over the whole history: the collector gives no day for them. */
function aiProjects(slow) {
  const byName = new Map();
  for (const s of aiSources(slow))
    for (const p of array(s.projects)) byName.set(p.name, [...(byName.get(p.name) ?? []), { ...p, source: s.name }]);
  return [...byName].map(([name, rows]) => ({ name, rows, output: total(rows, "output") })).sort((a, b) => b.output - a.output);
}

/** Prompts and conversations that a tool logs, next to its tokens when it has some: same name, same device. */
const aiActivity = (slow) => slow.flatMap((s) => array(s.ai?.activity).map((a) => ({ ...a, days: array(a.days), device: s.device })));
/** One entry per tool: { name, device, source, activity }. The tools with the most detail come first. */
function aiTools(slow) {
  const tools = aiSources(slow).map((source) => ({ name: source.name, device: source.device, source }));
  for (const activity of aiActivity(slow)) {
    const same = tools.find((t) => t.name === activity.name && t.device === activity.device);
    if (same) same.activity = activity;
    else tools.push({ name: activity.name, device: activity.device, activity });
  }
  return tools.sort((a, b) => !!b.activity - !!a.activity);
}
const prompts = (days) => sum(days, (d) => d.prompts);

/** A list of issues or PRs, whatever its shape: search result, connection or plain array. Null when not collected. */
const group = (v) => {
  if (!v || v.error) return null;
  const nodes = Array.isArray(v) ? v : array(v.nodes ?? v.items);
  return { nodes, count: v.issueCount ?? v.totalCount ?? v.count ?? nodes.length };
};

/** Every device can collect the same accounts: keep each one once, from the newest file. */
function githubAccounts(slow) {
  const accounts = new Map();
  for (const s of [...slow].sort((a, b) => time(b.updated_at) - time(a.updated_at)))
    for (const a of array(s.github?.accounts)) {
      if (accounts.has(a.login)) continue;
      const repos = array(a.repos), prs = group(a.prs);
      accounts.set(a.login, {
        ...a, repos, stale: s.github.stale,
        issues: group(a.issues) ?? { nodes: [], count: 0 },
        next: group(a.next) ?? { nodes: [], count: 0 },
        prs: prs ?? { nodes: [], count: sum(repos, (r) => r.pullRequests?.totalCount), listed: false },
      });
    }
  return [...accounts.values()];
}

const gpus = (devices) => [devices?.gpu].flat().filter(ok);
const isUp = (n) => n.state === "up";
const running = (guests) => guests.filter((g) => g.status === "running");
const linesLike = (lines, raw) => lines.flatMap((l, i) => (l === raw ? [i] : []));
const openTasks = (notes) => sum(notes, (n) => n.tasks.filter((t) => !t.done).length);
const peers = (fast) => array(fast?.server?.tailscale?.devices);

/** State of the collector: [class of the dot, text]. */
function hubStatus(data, collecting) {
  if (collecting) return ["vd-busy-dot", "Collecte en cours"];
  if (!data.fast) return ["", "Pas de collecteur sur cet appareil"];
  return isLate(data.fast) ? ["vd-late", "Le collecteur ne répond plus"] : ["vd-live", "Collecteur actif"];
}

/** What deserves attention now: [icon, text, section]. */
function alerts({ fast }) {
  const out = [];
  if (isLate(fast)) out.push(["clock-alert", `Le collecteur ne répond plus (${ago(fast.updated_at)})`, "devices"]);
  for (const id of ["devices", "server"])
    if (fast?.[id]?.error) out.push(["circle-alert", `${SECTIONS[id].label} : ${fast[id].error}`, id]);
  for (const b of array(fast?.devices?.batteries))
    if (b.percent <= 20 && b.status !== "Charging") out.push(["battery-low", `${b.name} : ${b.percent} %`, "devices"]);
  const h = fast?.devices?.host;
  if (h?.disk_total && h.disk_used / h.disk_total >= 0.9) out.push(["hard-drive", `Disque du PC : ${percent(h.disk_used / h.disk_total)}`, "devices"]);
  const px = fast?.server?.proxmox;
  if (px?.error) out.push(["server", `Proxmox : ${px.error}`, "server"]);
  for (const n of array(px?.nodes)) if (n.status !== "online") out.push(["server", `${n.name} : ${n.status}`, "server"]);
  for (const g of array(px?.guests)) if (g.status !== "running") out.push(["server", `${g.name} : ${g.status}`, "server"]);
  for (const x of array(px?.storage))
    if (x.maxdisk > 0 && x.disk / x.maxdisk >= 0.9) out.push(["hard-drive", `Stockage ${x.name} : ${percent(x.disk / x.maxdisk)}`, "server"]);
  return out;
}

/** One [label, value, detail] line per section, for the overview and the code blocks. */
function summary({ fast, slow }, id) {
  if (id === "ai") {
    const rows = aiRows(slow);
    return ["Tokens IA aujourd'hui", rows.length ? short(total(since(rows, localDay()), "output")) : "—", `${short(total(since(rows, localDay(6)), "output"))} sur 7 jours`];
  }
  if (id === "github") {
    const accounts = githubAccounts(slow);
    if (!accounts.length) return ["Issues ouvertes", "—", "GitHub non disponible"];
    return ["Issues ouvertes", num(sum(accounts, (a) => a.issues.count)), `${num(sum(accounts, (a) => a.next.count))} à faire ensuite`];
  }
  if (id === "devices") {
    const h = fast?.devices?.host;
    return ["Mémoire du PC", ok(h) ? percent(h.mem_used / h.mem_total) : "—", ok(h) ? `allumé depuis ${duration(h.uptime)}` : "non disponible"];
  }
  const guests = fast?.server?.proxmox?.guests;
  if (!guests) return ["Applications du serveur", "—", "non disponible"];
  return ["Applications du serveur", `${running(guests).length} / ${guests.length}`, "actives"];
}

// --- small building blocks -------------------------------------------------

const muted = (el, text) => el.createEl("p", { cls: "vd-muted", text });
const icon = (el, name, cls = "") => setIcon(el.createSpan({ cls: `vd-icon ${cls}`, attr: { "aria-hidden": "true" } }), name);

/** Takes its name from a visible text. With aria-label, Obsidian would show that same text again as a tooltip. */
function named(el, textEl, id) {
  textEl.id = `vd-${encodeURIComponent(id)}`; // a space would split the reference
  el.setAttribute("aria-labelledby", textEl.id);
}

/** key: stable name, so that keyboard focus survives a redraw. */
function button(el, { text, icon: name, label, key, cls = "", pressed, disabled }, onClick) {
  const b = el.createEl("button", { cls: `vd-btn ${cls}`, attr: { type: "button" } });
  if (name) icon(b, name);
  if (text) b.createSpan({ cls: "vd-btn-text", text });
  if (label) b.setAttribute("aria-label", label);
  if (key) b.dataset.key = key;
  if (pressed !== undefined) b.setAttribute("aria-pressed", String(pressed));
  b.disabled = !!disabled;
  b.addEventListener("click", onClick);
  return b;
}

function segmented(el, name, options, current, onPick) {
  const box = el.createDiv({ cls: "vd-segmented", attr: { role: "group", "aria-label": name } });
  for (const [id, text] of Object.entries(options))
    button(box, { text, key: `${name}:${id}`, pressed: id === current }, () => onPick(id));
}

function search(el, value, placeholder, onInput) {
  const box = el.createDiv({ cls: "vd-search" });
  icon(box, "search");
  const input = box.createEl("input", { type: "search", attr: { placeholder, "aria-label": placeholder, spellcheck: "false" } });
  input.value = value;
  input.dataset.key = "search";
  input.addEventListener("input", () => onInput(input.value));
}

/** Returns true when the section can be shown; otherwise says why not. */
function usable(el, section) {
  if (ok(section)) return true;
  muted(el, section ? `Non disponible : ${section.error}` : "Pas de données sur cet appareil.");
  return false;
}

function heading(el, text, detail) {
  const h = el.createEl("h3", { cls: "vd-h", text });
  if (detail) h.createSpan({ cls: "vd-muted", text: detail });
}

const grid = (el, cls = "") => el.createDiv({ cls: `vd-grid ${cls}` });

/** items: { label, value, detail, icon, draw, pressed, onClick }. draw adds a small graphic at the bottom. */
function tiles(el, items) {
  const row = grid(el, "vd-tiles");
  for (const { label, value, detail, icon: name, draw, pressed, onClick } of items) {
    const tile = row.createEl(onClick ? "button" : "div", { cls: `vd-card vd-tile${onClick ? " vd-link" : ""}` });
    const head = tile.createDiv({ cls: "vd-tile-label" });
    if (name) icon(head, name);
    head.createSpan({ text: label });
    tile.createDiv({ cls: "vd-value", text: value });
    if (detail) tile.createDiv({ cls: "vd-muted", text: detail });
    if (draw) draw(tile.createDiv({ cls: "vd-graphic" }));
    if (!onClick) continue;
    if (pressed !== undefined) tile.setAttribute("aria-pressed", String(pressed));
    tile.dataset.key = `tile:${label}`;
    tile.addEventListener("click", onClick);
  }
}

function sparkline(el, values, label) {
  const max = Math.max(1, ...values), step = 100 / Math.max(1, values.length - 1);
  const points = values.map((v, i) => `${(i * step).toFixed(1)} ${(22 - (v / max) * 19).toFixed(1)}`);
  const svg = el.createSvg("svg", { cls: "vd-spark", attr: { viewBox: "0 0 100 24", preserveAspectRatio: "none", role: "img", "aria-label": label } });
  svg.createSvg("path", { cls: "vd-spark-area", attr: { d: `M0 24L${points.join("L")}L100 24Z` } });
  svg.createSvg("path", { cls: "vd-spark-line", attr: { d: `M${points.join("L")}` } });
  svg.createSvg("path", { cls: "vd-spark-end", attr: { d: `M${points.at(-1)}h0` } }); // a round cap stays round when stretched
}

/** level: the bar warns when it gets full. */
function bar(el, ratio, level = false, tone = "") {
  const r = Math.max(0, Math.min(Number.isFinite(ratio) ? ratio : 0, 1));
  const cls = !level || r < 0.8 ? tone : r < 0.95 ? "vd-fill-warn" : "vd-fill-bad";
  el.createDiv({ cls: level ? "vd-bar vd-ticks" : "vd-bar" }).createDiv({ cls: `vd-fill ${cls}` }).style.width = `${r * 100}%`;
}

/** One segment per part, sized by its value. parts: { value, cls, label, onClick }. */
function segments(el, parts, label) {
  const clickable = parts.some((p) => p.onClick);
  const box = el.createDiv({ cls: "vd-segments", attr: { role: clickable ? "group" : "img", "aria-label": label } });
  for (const p of parts) {
    const part = box.createDiv({ cls: `vd-segment ${p.cls ?? ""}`, attr: p.label ? { "aria-label": p.label } : {} });
    part.style.flexGrow = String(p.value);
    if (p.onClick) part.addEventListener("click", p.onClick); // the legend gives the same choice to the keyboard
  }
}

function pill(el, text, cls = "") {
  if (text) el.createSpan({ cls: `vd-pill ${cls}`, text });
}

/** level: false when a high value is not a problem. */
function meter(el, label, ratio, detail, value = percent(ratio), level = true) {
  const box = el.createDiv({ cls: "vd-meter" });
  const line = box.createDiv({ cls: "vd-between" });
  line.createSpan({ text: label });
  const right = line.createSpan({ cls: "vd-num" });
  if (detail) right.createSpan({ cls: "vd-muted", text: detail });
  right.createSpan({ cls: "vd-percent", text: value });
  bar(box, ratio, level);
}

const usage = (el, label, used, max) => meter(el, label, max > 0 ? used / max : NaN, `${bytes(used)} / ${bytes(max)}`);

function status(el, good, text) {
  const s = el.createSpan({ cls: "vd-status" });
  s.createSpan({ cls: good ? "vd-dot vd-on" : "vd-dot" });
  s.createSpan({ text });
}

/** badges: texts shown at the right of the title. */
function card(el, title, iconName, detail, badges = []) {
  const c = el.createDiv({ cls: "vd-card" });
  const head = c.createDiv({ cls: "vd-card-head" });
  if (iconName) icon(head, iconName);
  head.createDiv({ cls: "vd-card-title vd-grow", text: title });
  for (const b of badges) pill(head, b, "vd-pill-accent");
  if (detail) c.createDiv({ cls: "vd-muted", text: detail });
  return c;
}

/** One clickable line: text on the left, detail on the right. */
function row(el, { text, detail, icon: name, key }, onClick) {
  const b = el.createEl("button", { cls: "vd-row", attr: { type: "button" } });
  if (key) b.dataset.key = key;
  if (name) icon(b, name);
  b.createSpan({ cls: "vd-row-text", text });
  if (detail) b.createSpan({ cls: "vd-muted vd-row-detail", text: detail });
  b.addEventListener("click", onClick);
}

function facts(el, list) {
  for (const [label, value] of list) {
    const line = el.createDiv({ cls: "vd-between vd-fact" });
    line.createSpan({ cls: "vd-muted", text: label });
    line.createSpan({ text: String(value ?? "—") });
  }
}

/** rows: arrays of texts, or functions that fill the cell. */
function table(el, head, rows) {
  const t = el.createDiv({ cls: "vd-table-box" }).createEl("table", { cls: "vd-table" });
  const top = t.createEl("thead").createEl("tr");
  for (const text of head) top.createEl("th", { text, attr: { scope: "col" } });
  const body = t.createEl("tbody");
  for (const cells of rows) {
    const line = body.createEl("tr");
    for (const cell of cells) {
      const td = line.createEl("td");
      if (typeof cell === "function") cell(td);
      else td.setText(cell);
    }
  }
}

function late(el, fast) {
  if (isLate(fast)) el.createEl("p", { cls: "vd-warn", text: `Le collecteur ne répond plus : valeurs de ${when(fast.updated_at)}.` });
}

// --- overview --------------------------------------------------------------

/** The small graphic of each overview tile. */
function overviewGraphic(el, { fast, slow }, id) {
  if (id === "ai" && slow.length) sparkline(el, daily(aiRows(slow), "output", 14), "Tokens en sortie par jour, 14 derniers jours");
  if (id === "github") {
    const accounts = githubAccounts(slow);
    if (accounts.length) bar(el, sum(accounts, (a) => a.next.count) / sum(accounts, (a) => a.issues.count));
  }
  const h = fast?.devices?.host;
  if (id === "devices" && ok(h)) bar(el, h.mem_used / h.mem_total, true);
  const guests = array(fast?.server?.proxmox?.guests);
  if (id === "server" && guests.length)
    segments(el, guests.map((g) => ({ value: 1, cls: g.status === "running" ? "" : "vd-off", label: `${g.name} : ${g.status}` })), "État des applications");
}

/** One live figure per system, side by side: { icon, label, value, detail, ratio, good, section }. */
function healthCells({ fast, slow }) {
  const d = fast?.devices, h = ok(d?.host) ? d.host : null, [gpu] = gpus(d);
  const guests = fast?.server?.proxmox?.guests, mesh = peers(fast), accounts = githubAccounts(slow), rows = aiRows(slow);
  const today = since(rows, localDay());
  const online = mesh.filter((p) => p.online).length;
  return [
    h && { icon: "cpu", label: "Processeur", value: percent(h.load1 / h.threads), detail: typeof h.temp_c === "number" ? degrees(h.temp_c) : `charge ${num(h.load1)}`, ratio: h.load1 / h.threads, section: "devices" },
    h && { icon: "memory-stick", label: "Mémoire", value: percent(h.mem_used / h.mem_total), detail: `${bytes(h.mem_used)} utilisés`, ratio: h.mem_used / h.mem_total, section: "devices" },
    d?.gpu === null && { icon: "gpu", label: "GPU", value: "En veille", detail: "aucune charge", section: "devices" },
    gpu && { icon: "gpu", label: "GPU", value: percent(gpu.util_pct / 100), detail: degrees(gpu.temp_c), ratio: gpu.util_pct / 100, section: "devices" },
    guests && { icon: "boxes", label: "Serveur", value: `${running(guests).length} / ${guests.length}`, detail: "applications", good: running(guests).length === guests.length, section: "server" },
    mesh.length && { icon: "waypoints", label: "Tailscale", value: `${online} / ${mesh.length}`, detail: "en ligne", good: fast.server.tailscale.state === "Running", section: "server" },
    rows.length && { icon: "bot", label: "IA", value: short(total(today, "output")), detail: "tokens aujourd'hui", section: "ai" },
    accounts.length && { icon: "github", label: "GitHub", value: num(sum(accounts, (a) => a.issues.count)), detail: `issues · ${num(sum(accounts, (a) => a.prs.count))} PR`, section: "github" },
  ].filter(Boolean);
}

function drawHealth(el, hub) {
  const strip = el.createDiv({ cls: "vd-card vd-strip" });
  for (const c of healthCells(hub.data)) {
    const cell = strip.createEl("button", { cls: "vd-cell", attr: { type: "button" } });
    cell.dataset.key = `health:${c.label}`;
    cell.addEventListener("click", () => hub.go(c.section));
    const head = cell.createDiv({ cls: "vd-tile-label" });
    icon(head, c.icon);
    head.createSpan({ cls: "vd-grow", text: c.label });
    if (c.good !== undefined) head.createSpan({ cls: `vd-state ${c.good ? "vd-state-ok" : "vd-state-warn"}`, attr: { role: "img", "aria-label": c.good ? "Tout va bien" : "À vérifier" } });
    cell.createDiv({ cls: "vd-cell-value", text: c.value });
    cell.createDiv({ cls: "vd-muted", text: c.detail });
    if (c.ratio !== undefined) bar(cell, c.ratio, true);
  }
}

/** Three facts and the shortcut key of each view. */
function jumpFacts({ fast, slow, next, feedback }, id) {
  if (id === "ai") {
    const rows = since(aiRows(slow), localDay(29));
    return [["Premier modèle", ranking(rows, "model")[0]?.[0]], ["Tokens, 30 jours", short(total(rows, "output"))], ["Servi par le cache", percent(hitRatio(rows))]];
  }
  if (id === "github") {
    const accounts = githubAccounts(slow);
    return [["Dépôts", num(sum(accounts, (a) => a.repos.length))], ["Tâches des notes", num(openTasks(next))], ["Retours", num(feedback.length)]];
  }
  if (id === "devices") {
    const d = fast?.devices ?? {}, low = array(d.batteries).reduce((a, b) => (!a || b.percent < a.percent ? b : a), null);
    return [["Écrans", num(array(d.monitors).length)], [low ? low.name : "Batterie", low && `${low.percent} %`], ["Appareils USB", num(array(d.usb).length)]];
  }
  const px = fast?.server?.proxmox ?? {}, [node] = array(px.nodes);
  return [["Processeur", percent(node?.cpu)], ["Mémoire", percent(node?.mem / node?.maxmem)], ["Allumé depuis", duration(node?.uptime)]];
}

/** Every AI tool side by side, last 7 days. */
function drawAiTools(el, hub) {
  const { slow, fast } = hub.data, week = localDay(6), many = slow.length > 1;
  const tools = [
    ...aiTools(slow).filter((t) => ok(t.source) || ok(t.activity)).map(({ name, device, source: s, activity: a }) => {
      const asked = a && plural(prompts(since(a.days, week)), "demande");
      return ok(s)
        ? { label: name, value: short(total(since(s.rows, week), "output")), detail: join("tokens en sortie", asked, many && device),
            draw: (box) => sparkline(box, daily(s.rows, "output", 14), "Tokens par jour, 14 derniers jours") }
        : { label: name, value: num(prompts(since(a.days, week))), detail: join("demandes", many && device),
            draw: (box) => sparkline(box, periods(a.days, 14).list.map((p) => prompts(inPeriod(a.days, p))), "Demandes par jour, 14 derniers jours") };
    }),
    ...(ok(fast?.herdr) ? [{
      label: "Herdr", value: duration(fast.herdr.open_secs), detail: fast.herdr.day === localDay() ? "ouvert aujourd'hui" : `ouvert le ${swissDay(fast.herdr.day ?? "")}`, icon: "square-terminal",
      draw: (box) => bar(box, fast.herdr.foreground_secs / fast.herdr.open_secs),
    }] : []),
  ];
  if (!tools.length) return;
  heading(el, "Outils IA", "7 derniers jours");
  tiles(el, tools.map((t) => ({ icon: toolIcon(t.label), ...t, onClick: () => hub.go("ai") })));
}

function drawOverview(el, hub) {
  const { data } = hub;
  if (!data.slow.length && !data.fast) {
    muted(el, `Pas de données dans « ${hub.plugin.settings.dataFolder} ». Vérifie le dossier dans les réglages du plugin et lance le collecteur.`);
    return;
  }
  late(el, data.fast);
  const ids = ["ai", "github", "devices", "server"];
  tiles(el, ids.map((id) => {
    const [label, value, detail] = summary(data, id);
    return { label, value, detail, icon: SECTIONS[id].icon, draw: (box) => overviewGraphic(box, data, id), onClick: () => hub.go(id) };
  }));

  heading(el, "État du système", "dernière collecte");
  drawHealth(el, hub);

  drawAiTools(el, hub);

  const list = alerts(data);
  heading(el, "À regarder", list.length ? plural(list.length, "point") : "");
  if (list.length) {
    const box = el.createDiv({ cls: "vd-list" });
    for (const [name, text, section] of list) row(box, { text, icon: name, key: `alert:${text}` }, () => hub.go(section));
  } else muted(el, "Rien à signaler.");

  heading(el, "Accès rapide");
  const jump = grid(el);
  for (const id of ids) {
    const c = jump.createEl("button", { cls: "vd-card vd-link vd-tile", attr: { type: "button" } });
    c.dataset.key = `jump:${id}`;
    c.addEventListener("click", () => hub.go(id));
    const head = c.createDiv({ cls: "vd-card-head" });
    icon(head, SECTIONS[id].icon);
    head.createDiv({ cls: "vd-card-title vd-grow", text: SECTIONS[id].label });
    head.createEl("kbd", { text: String(Object.keys(SECTIONS).indexOf(id) + 1) });
    facts(c, jumpFacts(data, id));
  }

  const columns = el.createDiv({ cls: "vd-columns" });
  const next = columns.createDiv();
  heading(next, "Prochaines tâches");
  const tasks = githubAccounts(data.slow).flatMap((a) => a.next.nodes).slice(0, 6);
  if (tasks.length) issueRows(next, hub, tasks);
  else muted(next, "Aucune issue à faire ensuite.");

  const models = columns.createDiv();
  heading(models, "Modèles les plus utilisés", "7 jours");
  const top = ranking(since(aiRows(data.slow), localDay(6)), "model").slice(0, 5), tones = modelTones(data.slow);
  if (!top.length) return void muted(models, "Aucun usage sur cette période.");
  const c = models.createDiv({ cls: "vd-card" });
  for (const [name, n] of top) modelBar(c, name, n, top[0][1], tones.get(name));
}

// --- AI usage --------------------------------------------------------------

function modelBar(el, name, value, max, tone = "vd-tone-rest", detail = "") {
  const line = el.createDiv({ cls: "vd-meter" });
  const head = line.createDiv({ cls: "vd-between" });
  head.createSpan({ cls: "vd-name", text: name });
  head.createSpan({ cls: "vd-num", text: short(value) });
  bar(line, value / max, false, tone);
  if (detail) line.createDiv({ cls: "vd-muted", text: detail });
}

function drawAiFilters(el, hub) {
  segmented(el, "Période", RANGES, hub.ui.range, (range) => hub.set({ range }));
  if (hub.model) button(el, { text: hub.model, icon: "x", key: "model-clear", cls: "vd-chip", pressed: true, label: `Retirer le filtre ${hub.model}` }, () => hub.filterModel(hub.model));
}

/** The next round number, so that the two axis labels are easy to read. */
function niceMax(n) {
  const unit = 10 ** Math.floor(Math.log10(Math.max(n, 2)));
  return [1, 1.2, 1.6, 2, 3, 4, 5, 6, 8, 10].find((m) => m * unit >= n) * unit;
}

/** Columns over time. columns: { from, to, value, parts: [name, value, tone] }. */
function columnChart(el, columns) {
  const max = niceMax(Math.max(...columns.map((c) => c.value)));
  const plot = el.createDiv({ cls: "vd-plot" });
  for (const level of [1, 0.5]) {
    const line = plot.createDiv({ cls: "vd-gridline" });
    line.style.bottom = `${level * 100}%`;
    line.createSpan({ cls: "vd-num", text: short(max * level) });
  }
  const axis = el.createDiv({ cls: "vd-axis vd-muted" });
  const every = Math.ceil(columns.length / 7);
  columns.forEach((c, i) => {
    const day = (c.from === c.to ? "" : `${swissDay(c.from)} au `) + swissDay(c.to);
    const lines = c.parts.length > 1 ? c.parts.map(([name, v]) => `${name} : ${short(v)}`) : [];
    const col = plot.createDiv({ cls: "vd-col", attr: { role: "img", "aria-label": [`${day} : ${short(c.value)}`, ...lines].join("\n") } });
    const stack = col.createDiv({ cls: "vd-stack" });
    stack.style.height = `${(c.value / max) * 100}%`;
    for (const [, v, tone] of c.parts) stack.createDiv({ cls: `vd-part ${tone}` }).style.flexGrow = String(v);
    const fromEnd = columns.length - 1 - i;
    axis.createSpan().createSpan({ text: fromEnd % every ? "" : fromEnd ? swissDay(c.to).slice(0, 5) : "Auj." });
  });
}

const pace = (size) => (size > 1 ? `par groupe de ${size} jours` : "par jour");

/** Stacked columns, one tone per model. */
function usageChart(el, rows, hub, tones) {
  const { metric, range } = hub.ui, { size } = periods(rows, range), columns = modelColumns(rows, range, metric, tones);
  heading(el, METRICS[metric], pace(size));
  const box = el.createDiv({ cls: "vd-card" });
  columnChart(box, columns);
  table(hub.details(box, "ai-table", "Voir les valeurs"), [size > 1 ? "Jusqu'au" : "Jour", ...Object.values(METRICS)],
    [...columns].reverse().filter((c) => c.value).map((c) => [swissDay(c.to), ...Object.keys(METRICS).map((m) => num(total(inPeriod(rows, c), m)))]));
}

/** Share of each model. A click on a segment or on its name filters the whole page. */
function modelShare(el, rows, hub, tones) {
  const all = total(rows, "output");
  if (!all) return;
  heading(el, "Répartition par modèle", "part des tokens en sortie, clique pour filtrer");
  const c = el.createDiv({ cls: "vd-card" });
  // Fixed order and tones, so a model does not change color with the period.
  const order = [...tones.keys()];
  const rank = (name) => (order.includes(name) ? order.indexOf(name) : TONES);
  const parts = ranking(rows, "model").filter((p) => p[1] > 0).sort((a, b) => rank(a[0]) - rank(b[0]));
  const tone = (name) => `${tones.get(name) ?? "vd-tone-rest"}${hub.model && hub.model !== name ? " vd-dim" : ""}`;
  segments(c, parts.map(([name, n]) => ({ value: n, cls: tone(name), label: `${name} : ${share(n / all)}`, onClick: () => hub.filterModel(name) })), "Répartition des tokens par modèle");
  const legend = c.createDiv({ cls: "vd-legend" });
  for (const [name, n] of parts) {
    const b = button(legend, { key: `model:${name}`, cls: "vd-chip", pressed: hub.model === name }, () => hub.filterModel(name));
    b.createSpan({ cls: `vd-swatch ${tone(name)}` });
    b.createSpan({ cls: "vd-name", text: name });
    b.createSpan({ cls: "vd-num vd-muted", text: share(n / all) });
  }
}

const toolIcon = (name) => [[/claude/i, "sparkles"], [/qwen/i, "cpu"], [/gemini/i, "gem"]].find(([re]) => re.test(name))?.[1] ?? "bot";

function drawAi(el, hub) {
  const { slow, fast } = hub.data, { range, metric } = hub.ui, from = firstDay(range);
  const everything = aiRows(slow), tones = modelTones(slow), inRange = since(everything, from);
  const only = (rows) => (hub.model ? rows.filter((r) => r.model === hub.model) : rows);
  const rows = only(inRange), history = only(everything);
  for (const s of slow) if (!ok(s.ai)) muted(el, `${s.device} : ${s.ai?.error ?? "pas de données IA"}.`);

  const trend = (key) => (box) => sparkline(box, daily(history, key, 14), "Par jour, 14 derniers jours");
  const details = { output: `${short(total(since(history, localDay()), "output"))} aujourd'hui`, input: "hors cache", cache: "lu et écrit", replies: `${num(total(since(history, localDay()), "replies"))} aujourd'hui` };
  const hit = hitRatio(rows);
  tiles(el, [
    ...Object.entries(METRICS).map(([id, label]) => ({
      label, value: short(total(rows, id)), detail: details[id], draw: trend(id), pressed: id === metric, onClick: () => hub.set({ metric: id }),
    })),
    { label: "Servi par le cache", value: percent(hit), detail: "part des tokens lus", draw: (box) => bar(box, hit) },
    { label: "Par réponse", value: num(perReply(rows)), detail: "tokens en sortie", draw: (box) => sparkline(box, periods(history, 14).list.map((p) => perReply(inPeriod(history, p)) ?? 0), "Par jour, 14 derniers jours") },
  ]);

  usageChart(el, rows, hub, tones);
  modelShare(el, inRange, hub, tones);

  heading(el, "Par outil");
  const tools = aiTools(slow);
  for (const t of tools) if (t.activity) activityCard(el, hub, t, only, tones);
  const cards = grid(el, "vd-quarters");
  for (const { source: s, activity } of tools) {
    if (activity) continue;
    const mine = since(only(s.rows), from);
    const c = card(cards, s.name, toolIcon(s.name), join(s.device, s.rows.length && `depuis le ${swissDay(s.rows.reduce((a, r) => (r.day < a ? r.day : a), localDay()))}`));
    if (s.stale) muted(c, "Dernière collecte échouée : anciennes valeurs.");
    if (s.error) {
      muted(c, `Non disponible : ${s.error}`);
      continue;
    }
    if (!mine.length) {
      muted(c, hub.model ? "Ce modèle n'est pas utilisé ici." : "Aucun usage sur cette période.");
      continue;
    }
    c.createDiv({ cls: "vd-value", text: short(total(mine, "output")) });
    c.createDiv({ cls: "vd-muted", text: `tokens en sortie · ${plural(total(mine, "replies"), "réponse")}` });
    facts(c, [["Servi par le cache", percent(hitRatio(mine))], ["Tokens par réponse", num(perReply(mine))]]);
    const models = ranking(mine, "model");
    for (const [name, n] of models) modelBar(c, name, n, models[0][1] || 1, tones.get(name));
  }
  if (fast?.herdr) herdrCard(cards, fast.herdr);
  if (!cards.childElementCount) muted(el, "Pas de données sur cet appareil.");

  drawProjects(el, hub);
}

/** Figures side by side: [label, text]. */
function figures(el, list) {
  const box = el.createDiv({ cls: "vd-facts" });
  for (const [label, text] of list) {
    const f = box.createDiv();
    f.createDiv({ cls: "vd-cell-value", text });
    f.createDiv({ cls: "vd-muted", text: label });
  }
}

/** Columns of one set of rows, stacked by model. */
const modelColumns = (rows, range, metric, tones) => periods(rows, range).list.map((p) => {
  const inside = inPeriod(rows, p), value = total(inside, metric);
  const parts = [...tones].map(([name, tone]) => [name, total(inside.filter((r) => r.model === name), metric), tone]);
  parts.push(["Autres", value - sum(parts, (x) => x[1]), "vd-tone-rest"]);
  return { ...p, value, parts: parts.filter((x) => x[1] > 0) };
});

/** Large card of a tool that logs its activity: tokens when known, prompts, conversations, workspaces. */
function activityCard(el, hub, { name, device, source, activity: a }, only, tones) {
  const { range } = hub.ui, from = firstDay(range);
  const rows = only(source?.rows ?? []), mine = since(rows, from), days = since(a.days, from);
  const c = card(el, name, toolIcon(name), device, [ok(source) ? "" : "tokens non exposés localement"]);
  c.addClass("vd-hero");
  if (!usable(c, a)) return;
  const active = days.filter((d) => d.prompts > 0).length, steps = sum(days, (d) => d.steps);
  figures(c, [
    ...(ok(source) ? [
      [METRICS.output, short(total(mine, "output"))], [METRICS.input, short(total(mine, "input"))], [METRICS.cache, short(total(mine, "cache"))],
      ["Servi par le cache", percent(hitRatio(mine))], [METRICS.replies, num(total(mine, "replies"))],
    ] : []),
    ["Demandes", num(prompts(days))], ["Demandes par jour actif", active ? num(Math.round(prompts(days) / active)) : "—"],
    ...(steps ? [["Étapes", num(steps)]] : []),
    ["Conversations au total", num(a.total_conversations ?? a.conversations)],
  ]);
  const box = c.createDiv({ cls: "vd-columns" });
  const part = (title) => {
    const column = box.createDiv();
    column.createDiv({ cls: "vd-caption", text: title });
    return column;
  };
  if (ok(source)) columnChart(part(`${METRICS.output} ${pace(periods(rows, range).size)}`), modelColumns(rows, range, "output", tones));
  const shown = periods(a.days, range);
  columnChart(part(`Demandes ${pace(shown.size)}`), shown.list.map((p) => {
    const n = prompts(inPeriod(a.days, p));
    return { ...p, value: n, parts: n ? [["Demandes", n, "vd-tone-0"]] : [] };
  }));
  const models = ranking(mine, "model");
  if (models.length) {
    const column = part("Modèles, tokens en sortie");
    for (const [model, n] of models) modelBar(column, model, n, models[0][1] || 1, tones.get(model));
  }
  const spaces = array(a.top_workspaces).slice(0, 5);
  if (spaces.length) {
    const column = part("Espaces de travail, conversations au total");
    for (const w of spaces) modelBar(column, w.name, w.conversations, spaces[0].conversations || 1, "vd-tone-0");
  }
}

function herdrCard(cards, h) {
  const c = card(cards, "Herdr", "square-terminal", "cet appareil");
  if (!usable(c, h)) return;
  c.createDiv({ cls: "vd-value", text: duration(h.open_secs) });
  c.createDiv({ cls: "vd-muted", text: h.day === localDay() ? "ouvert aujourd'hui" : `ouvert le ${swissDay(h.day ?? "")}` });
  if (h.open_secs > 0) meter(c, "Au premier plan", h.foreground_secs / h.open_secs, duration(h.foreground_secs), undefined, false);
  facts(c, [...(typeof h.working_secs === "number" ? [["Temps de travail des agents", duration(h.working_secs)]] : []), ["Terminaux actifs", num(h.terminals_live)],
    ...(typeof h.agents_open === "number" ? [["Agents au travail maintenant", `${num(h.agents_working)} / ${num(h.agents_open)}`]] : [])]);
  for (const a of array(h.agents)) {
    const line = c.createDiv({ cls: "vd-between" });
    line.createSpan({ text: a.app });
    status(line, a.state === "working", a.state === "working" ? "au travail" : a.state ?? "—");
  }
}

function drawProjects(el, hub) {
  const list = aiProjects(hub.data.slow);
  if (!list.length) return;
  heading(el, "Par projet", "tokens en sortie, tout l'historique, tous les modèles");
  const box = el.createDiv({ cls: "vd-card" });
  const line = (parent, p) => {
    const d = hub.details(parent, `project:${p.name}`, (s) => modelBar(s, p.name, p.output, list[0].output || 1, "vd-tone-0"));
    d.addClass("vd-project");
    table(d, ["Outil", ...Object.values(METRICS), "Servi par le cache"], p.rows.map((r) => [r.source, ...Object.keys(METRICS).map((m) => num(metricOf(r, m))), percent(hitRatio([r]))]));
  };
  for (const p of list.slice(0, 6)) line(box, p);
  if (list.length > 6) {
    const more = hub.details(box, "projects", plural(list.length - 6, "autre projet", "autres projets"));
    for (const p of list.slice(6)) line(more, p);
  }
}

// --- GitHub and feedback ---------------------------------------------------

const repoName = (i) => i.repository?.name ?? i.repo ?? "";

/** The first items, then the others in a foldable block. draw(parent, items) */
function folded(el, hub, key, items, limit, draw) {
  draw(el, items.slice(0, limit));
  if (items.length > limit) draw(hub.details(el, key, `${items.length - limit} de plus`), items.slice(limit));
}

function issueRows(el, hub, list, iconName) {
  const box = el.createDiv({ cls: "vd-list" });
  for (const i of list)
    row(box, { text: `#${i.number} ${i.title}`, icon: iconName, detail: join(i.isDraft && "brouillon", repoName(i), ago(i.updatedAt ?? i.updated_at)), key: `issue:${i.url}` }, () => hub.openUrl(i.url));
}

function githubTools(el, hub) {
  const { github, sort } = hub.ui;
  search(el, hub.query.github, "Chercher un dépôt, une issue, une tâche", (q) => hub.setQuery("github", q));
  segmented(el, "Afficher", GITHUB_TABS, github, (tab) => hub.set({ github: tab }));
  if (github === "all" || github === "repos") segmented(el, "Trier les dépôts", REPO_SORTS, sort, (by) => hub.set({ sort: by }));
}

function drawRepos(el, hub, repos) {
  const value = { recent: (r) => time(r.pushedAt), issues: (r) => r.issues?.totalCount ?? 0, stars: (r) => r.stargazerCount ?? 0 }[hub.ui.sort];
  const box = grid(el, "vd-wide");
  for (const r of [...repos].sort((a, b) => value(b) - value(a) || time(b.pushedAt) - time(a.pushedAt))) {
    const c = box.createEl("button", { cls: "vd-card vd-link vd-tile", attr: { type: "button" } });
    c.dataset.key = `repo:${r.url}`;
    c.addEventListener("click", () => hub.openUrl(r.url));
    const head = c.createDiv({ cls: "vd-card-head" });
    icon(head, r.isArchived ? "archive" : r.isPrivate ? "lock" : "book-marked");
    head.createDiv({ cls: "vd-card-title vd-grow", text: r.name });
    pill(head, r.primaryLanguage?.name, "vd-pill-accent");
    c.createDiv({ cls: "vd-muted", text: join(r.isPrivate ? "privé" : "public", r.isArchived && "archivé", `push ${ago(r.pushedAt)}`) });
    const counts = c.createDiv({ cls: "vd-counts" });
    for (const [name, n, label] of [["circle-dot", r.issues?.totalCount, "issues ouvertes"], ["git-pull-request", r.pullRequests?.totalCount, "PR ouvertes"], ["star", r.stargazerCount, "étoiles"]]) {
      const item = counts.createSpan({ cls: n ? "vd-count" : "vd-count vd-zero", attr: { "aria-label": `${num(n)} ${label}` } });
      icon(item, name);
      item.createSpan({ cls: "vd-num", text: num(n) });
    }
  }
}

function drawGithub(el, hub) {
  const { data, ui } = hub, q = hub.query.github;
  const show = (tab) => ui.github === "all" || ui.github === tab;
  const accounts = githubAccounts(data.slow);
  const nothing = q.trim() ? "Aucun résultat." : "Rien ici.";
  const limit = ui.github === "all" && !q.trim() ? 6 : Infinity;
  if (!accounts.length && ui.github !== "feedback") usable(el, data.slow[0]?.github);

  for (const a of accounts) {
    if (ui.github === "feedback") break;
    heading(el, a.login, a.stale ? "dernière collecte échouée : anciennes valeurs" : "");
    if (ui.github === "all" && !q.trim())
      tiles(el, [
        { icon: "git-pull-request", label: "PR ouvertes", value: num(a.prs.count) },
        { icon: "circle-dot", label: "Issues ouvertes", value: num(a.issues.count) },
        { icon: "list-todo", label: "À faire ensuite", value: num(a.next.count) },
        { icon: "book-marked", label: "Dépôts", value: num(a.repos.length) },
        { icon: "activity", label: "Contributions", value: num(a.contributions_year), detail: "12 derniers mois" },
      ]);
    for (const [tab, title, found, iconName, what] of [
      ["prs", "PR ouvertes", a.prs, "git-pull-request", "PR"],
      ["tasks", "À faire ensuite", a.next, "list-todo", "issue"],
      ["issues", "Issues ouvertes", a.issues, "circle-dot", "issue"],
    ]) {
      if (!show(tab)) continue;
      const list = found.nodes.filter((i) => matches(q, `#${i.number}`, i.title, repoName(i)));
      heading(el, title, found.nodes.length && found.nodes.length < found.count ? `les ${found.nodes.length} plus récentes sur ${found.count}` : plural(list.length, what, what === "PR" ? "PR" : "issues"));
      if (list.length) folded(el, hub, `${a.login}:${tab}`, list, limit, (box, items) => issueRows(box, hub, items, iconName));
      else muted(el, found.listed === false && found.count ? `${num(found.count)} PR ouvertes, liste non collectée.` : nothing);
    }
    if (show("repos")) {
      const list = a.repos.filter((r) => matches(q, r.name, r.primaryLanguage?.name, r.isPrivate ? "privé" : "public", r.isArchived ? "archivé" : ""));
      heading(el, "Dépôts", plural(list.length, "dépôt"));
      if (list.length) drawRepos(el, hub, list);
      else muted(el, nothing);
    }
  }
  if (show("tasks")) drawNextNotes(el, hub, q, nothing);
  if (show("feedback")) drawFeedback(el, hub, q, nothing, limit);
}

function drawNextNotes(el, hub, q, nothing) {
  const set = hub.plugin.settings.nextNotesFolder.trim();
  if (!set && hub.ui.github === "all") return;
  const notes = hub.data.next.map((n) => ({ ...n, tasks: n.tasks.filter((t) => matches(q, n.name, t.text)) })).filter((n) => n.tasks.length);
  heading(el, "Notes « Next »", plural(openTasks(notes), "tâche"));
  if (!notes.length) muted(el, set ? nothing : "Choisis le dossier des notes « Next » dans les réglages du plugin.");
  for (const n of notes) {
    const d = hub.details(el, `next:${n.path}`, `${n.name} · ${openTasks([n])}`, !!q.trim());
    const box = d.createDiv({ cls: "vd-list" });
    for (const t of n.tasks) {
      const line = box.createDiv({ cls: `vd-task${t.done ? " vd-done" : ""}` });
      const check = button(line, { icon: t.done ? "square-check" : "square", key: `check:${n.path}:${t.line}`, cls: "vd-check" }, () => {
        check.disabled = true; // until the redraw: one click, one change
        hub.plugin.toggleTask(n.path, t);
      });
      check.setAttribute("role", "checkbox");
      check.setAttribute("aria-checked", String(t.done));
      row(line, { text: t.text, key: `task:${n.path}:${t.line}` }, () => hub.openNote(n.path));
      named(check, line.querySelector(".vd-row-text"), `check:${n.path}:${t.line}`);
    }
  }
}

function drawFeedback(el, hub, q, nothing, limit) {
  const set = folders(hub.plugin.settings.feedbackFolders).length > 0;
  if (!set && hub.ui.github === "all") return;
  const list = hub.data.feedback.filter((f) => matches(q, f.name, f.folder));
  heading(el, "Retours", plural(list.length, "document"));
  if (!list.length) return void muted(el, set ? nothing : "Choisis les dossiers de retours dans les réglages du plugin.");
  folded(el, hub, "feedback", list, limit, (parent, docs) => {
    const box = parent.createDiv({ cls: "vd-list" });
    for (const f of docs)
      row(box, { text: f.name, detail: join(f.folder, f.day && swissDay(f.day)), icon: f.pdf ? "file-text" : "message-square", key: `feedback:${f.path}` }, () => hub.openNote(f.path));
  });
}

// --- devices ---------------------------------------------------------------

/** Size of a screen on the desktop: scale and rotation applied. */
function monitorBox(m) {
  const scale = m.scale || 1, turned = m.transform % 2 === 1;
  const [w, h] = turned ? [m.height, m.width] : [m.width, m.height];
  return { w: w / scale, h: h / scale };
}

/** The screens at their real place, to scale. Without positions they stand side by side. */
function monitorMap(el, hub, monitors) {
  const placed = monitors.every((m) => typeof m.x === "number" && typeof m.y === "number");
  let next = 0;
  const boxes = monitors.map((m) => {
    const size = monitorBox(m), x = placed ? m.x : next;
    next += size.w;
    return { m, ...size, x, y: placed ? m.y : 0 };
  });
  const left = Math.min(...boxes.map((b) => b.x)), top = Math.min(...boxes.map((b) => b.y));
  const width = Math.max(...boxes.map((b) => b.x + b.w)) - left, height = Math.max(...boxes.map((b) => b.y + b.h)) - top;
  if (!(width > 0 && height > 0)) return;
  const current = monitors.find((m) => m.name === hub.monitor) ?? monitors.find((m) => m.focused) ?? monitors[0];

  const c = el.createDiv({ cls: "vd-card" });
  const map = c.createDiv({ cls: "vd-map", attr: { role: "group", "aria-label": "Disposition des écrans" } });
  map.style.aspectRatio = `${width} / ${height}`;
  map.style.maxWidth = `${Math.round((300 * width) / height)}px`; // at most 300px high
  for (const { m, w, h, x, y } of boxes) {
    const b = map.createEl("button", { cls: `vd-monitor${m.focused ? " vd-focused" : ""}`, attr: { type: "button", "aria-pressed": String(m === current), "aria-label": `${m.make} ${m.model}, ${m.width} × ${m.height}${m.focused ? ", actif" : ""}` } });
    b.dataset.key = `monitor:${m.name}`;
    Object.assign(b.style, { left: `${((x - left) / width) * 100}%`, top: `${((y - top) / height) * 100}%`, width: `${(w / width) * 100}%`, height: `${(h / height) * 100}%` });
    const face = b.createDiv({ cls: "vd-face" });
    face.createDiv({ cls: "vd-monitor-name", text: m.name });
    face.createDiv({ cls: "vd-monitor-size vd-num", text: `${m.width} × ${m.height}` });
    face.createDiv({ cls: "vd-monitor-size vd-num vd-muted", text: `${Math.round(m.refresh)} Hz` });
    b.addEventListener("click", () => hub.pickMonitor(m.name));
  }
  const info = c.createDiv({ cls: "vd-monitor-info" });
  const title = info.createDiv({ cls: "vd-card-head" });
  icon(title, "monitor");
  title.createDiv({ cls: "vd-card-title vd-grow", text: join([current.make, current.model].filter(Boolean).join(" "), current.name) });
  if (current.focused) pill(title, "actif", "vd-pill-accent");
  const list = info.createDiv({ cls: "vd-facts" });
  for (const [label, value] of [
    ["Définition", `${current.width} × ${current.height}`], ["Fréquence", `${Math.round(current.refresh)} Hz`], ["Échelle", `${current.scale ?? 1}×`],
    ["Position", placed ? `${current.x}, ${current.y}` : "non collectée"],
  ]) {
    const f = list.createDiv();
    f.createDiv({ cls: "vd-muted", text: label });
    f.createDiv({ cls: "vd-num", text: value });
  }
}

const CHARGE = { Charging: "en charge", Full: "pleine", Discharging: "sur batterie", "Not charging": "branchée, sans charge" };
const batteryIcon = (b) => (b.status === "Charging" ? "battery-charging" : b.percent <= 20 ? "battery-low" : b.percent >= 80 ? "battery-full" : "battery-medium");
const NET_ICONS = [[/wi-?fi|wlan|wireless/i, "wifi"], [/tailscale|vpn|tun|wireguard/i, "shield"], [/bridge|docker|veth|virt/i, "network"]];

function drawHost(el, d) {
  const box = grid(el, "vd-wide"), h = d.host;
  if (usable(box, h)) {
    const c = card(box, h.hostname ?? "PC", "pc-case", h.cpu);
    facts(c, [["Noyau", h.kernel], ["Threads", h.threads], ["Charge sur 1 min", num(h.load1)], ...(typeof h.load5 === "number" ? [["Charge sur 5 min", num(h.load5)]] : []), ["Allumé depuis", duration(h.uptime)]]);
    const load = card(box, "Utilisation", "gauge");
    meter(load, "Processeur", h.load1 / h.threads);
    usage(load, "Mémoire", h.mem_used, h.mem_total);
    if (h.swap_total > 0) usage(load, "Swap", h.swap_used, h.swap_total);
    usage(load, "Disque", h.disk_used, h.disk_total);
    if (typeof h.temp_c === "number") meter(load, "Température", h.temp_c / 100, "", degrees(h.temp_c));
  }
  if (d.gpu === null) card(box, "Carte graphique", "gpu", "En veille : aucune charge en ce moment.");
  for (const g of gpus(d)) {
    const c = card(box, g.name ?? "Carte graphique", "gpu", "Carte graphique");
    meter(c, "Utilisation", g.util_pct / 100);
    const used = g.vram_used_mb * 1024 ** 2, max = g.vram_total_mb * 1024 ** 2;
    usage(c, "Mémoire vidéo", Number.isFinite(used) ? used : undefined, Number.isFinite(max) ? max : undefined);
    if (typeof g.temp_c === "number") meter(c, "Température", g.temp_c / 100, "", degrees(g.temp_c));
  }
}

/** Controls only where the collector runs and gave an id; elsewhere the same card is read only. */
function drawAudio(el, hub, audio) {
  const { plugin } = hub, { patch } = plugin.sound;
  const box = grid(el, "vd-wide"), canAct = !!plugin.collector();
  const list = audio.map((a) => ({ ...a, ...patch[a.id] }));
  for (const a of list.sort((x, y) => y.kind.localeCompare(x.kind) || Number(y.default) - Number(x.default))) {
    const input = a.kind === "entrée", name = input ? (a.muted ? "mic-off" : "mic") : a.muted ? "volume-x" : "volume-2";
    const act = canAct && typeof a.id === "number" && typeof a.volume === "number";
    const c = card(box, a.name, act ? "" : name, act ? "" : join(a.kind, a.default && "par défaut"));
    c.addClass("vd-audio");
    c.toggleClass("vd-active", !!a.default);
    if (!act) {
      const line = c.createDiv({ cls: "vd-between" });
      line.createSpan({ text: a.muted ? "Muet" : "Volume" });
      line.createSpan({ cls: "vd-num vd-percent", text: percent(a.volume ?? NaN) });
      bar(c, a.volume, false, a.muted ? "vd-tone-rest" : "");
      continue;
    }
    const key = `audio:${a.id}`;
    const info = c.createDiv({ cls: "vd-audio-info" });
    info.createSpan({ cls: "vd-muted vd-grow", text: join(a.kind, a.default && "par défaut", a.muted && "muet") });
    if (!a.default)
      button(info, { text: "Par défaut", label: `Utiliser par défaut : ${a.name}`, key: `${key}:default`, cls: "vd-chip" }, () => {
        for (const x of list) if (x.kind === a.kind && typeof x.id === "number") patch[x.id] = { ...patch[x.id], default: x === a };
        plugin.setSound(["--audio-default", String(a.id)]);
        hub.drawBody();
      });

    const line = c.createDiv({ cls: "vd-audio-line" });
    button(line, { icon: name, label: `Muet : ${a.name}`, key: `${key}:mute`, pressed: !!a.muted }, () => {
      patch[a.id] = { ...patch[a.id], muted: !a.muted };
      plugin.setSound(["--audio-mute", String(a.id)]);
      hub.drawBody();
    });
    let level = Math.round(a.volume * 100);
    const step = (by) => button(line, { icon: by < 0 ? "minus" : "plus", label: `${by < 0 ? "−" : "+"}5 % : ${a.name}`, key: `${key}:${by}` }, () => set(level + by));
    step(-5);
    const slider = line.createEl("input", { type: "range", cls: `vd-slider${a.muted ? " vd-off" : ""}`, attr: { min: "0", max: String(MAX_VOLUME), step: "1" } });
    named(slider, c.querySelector(".vd-card-title"), key);
    slider.dataset.key = `${key}:volume`;
    step(5);
    const value = line.createSpan({ cls: "vd-num vd-percent" });
    const show = () => {
      slider.value = String(level);
      slider.setAttribute("aria-valuetext", `${level} %`);
      slider.style.setProperty("--vd-level", String(Math.min(1, level / MAX_VOLUME)));
      value.setText(`${level} %`);
    };
    const set = (pct) => {
      level = Math.max(0, Math.min(MAX_VOLUME, pct));
      show();
      patch[a.id] = { ...patch[a.id], volume: level / 100 };
      plugin.setVolume(a.id, level);
    };
    slider.addEventListener("input", () => set(Number(slider.value)));
    // A redraw would take the slider away from the pointer that holds it.
    slider.addEventListener("pointerdown", () => (hub.sliding = true));
    for (const end of ["pointerup", "pointercancel"]) slider.addEventListener(end, () => hub.release());
    show();
  }
}

function drawDevices(el, hub) {
  const { fast } = hub.data, d = fast?.devices;
  late(el, fast);
  if (!usable(el, d)) return;
  heading(el, "PC");
  drawHost(el, d);

  heading(el, "Écrans", Array.isArray(d.monitors) ? plural(d.monitors.length, "branché") : "");
  if (usable(el, d.monitors) && d.monitors.length) monitorMap(el, hub, d.monitors);

  heading(el, "Son");
  if (usable(el, d.audio)) drawAudio(el, hub, array(d.audio));

  const batteries = array(d.batteries);
  if (batteries.length) {
    heading(el, "Batteries");
    const box = grid(el);
    for (const b of batteries) {
      const low = b.percent <= 20 && b.status !== "Charging";
      const c = card(box, b.name, batteryIcon(b), CHARGE[b.status] ?? b.status ?? "");
      const value = c.createDiv({ cls: "vd-value", text: `${b.percent} %` });
      if (low) value.createSpan({ cls: "vd-muted", text: " à recharger" });
      bar(c, b.percent / 100, false, low ? "vd-fill-bad" : "");
    }
  }

  const network = array(d.network);
  if (network.length) {
    heading(el, "Réseau", `${network.filter(isUp).length} / ${network.length} connectées`);
    const box = grid(el);
    for (const n of [...network].sort((a, b) => isUp(b) - isUp(a))) {
      const { name, kind = "" } = n;
      const c = card(box, name, NET_ICONS.find(([re]) => re.test(`${kind} ${name}`))?.[1] ?? "ethernet-port", kind);
      const line = c.createDiv({ cls: "vd-between" });
      status(line, isUp(n), isUp(n) ? "connectée" : n.state === "down" ? "déconnectée" : "état non indiqué"); // tunnels never report one
      if (isUp(n) && n.speed_mbps > 0) line.createSpan({ cls: "vd-num", text: n.speed_mbps >= 1000 ? `${num(n.speed_mbps / 1000)} Gbit/s` : `${num(n.speed_mbps)} Mbit/s` });
    }
  }

  heading(el, "Dock, clavier, souris et USB");
  if (usable(el, d.usb)) {
    const docks = d.usb.filter((u) => /dock/i.test(u.name));
    const box = grid(el);
    for (const u of docks) status(card(box, u.name.replace(/_/g, " "), "plug").createDiv(), true, "branché");
    if (!docks.length) muted(el, "Aucun dock détecté.");
    table(hub.details(el, "usb", plural(d.usb.length, "appareil USB", "appareils USB")), ["Appareil", "Identifiant"], d.usb.map((u) => [u.name.replace(/_/g, " "), u.id ?? "—"]));
  }
  const inputs = array(d.inputs);
  if (inputs.length) table(hub.details(el, "inputs", plural(inputs.length, "clavier ou souris", "claviers et souris")), ["Appareil", "Type"], inputs.map((i) => [i.name, i.kind]));
}

// --- server ----------------------------------------------------------------

function serverTools(el, hub) {
  search(el, hub.query.server, "Chercher un conteneur, une VM, un appareil", (q) => hub.setQuery("server", q));
  segmented(el, "Applications", GUEST_TABS, hub.ui.guests, (guests) => hub.set({ guests }));
}

const isVm = (g) => /qemu|vm/i.test(g.kind ?? g.type);
const guestType = (g) => (isVm(g) ? "VM" : "LXC");

function drawServer(el, hub) {
  const { fast } = hub.data, s = fast?.server, q = hub.query.server;
  late(el, fast);
  if (!usable(el, s)) return;
  const px = s.proxmox;
  if (usable(el, px)) {
    const guests = array(px.guests), state = hub.ui.guests;
    if (!q.trim())
      for (const n of array(px.nodes)) {
        const c = card(el, n.name, "server", "Hôte Proxmox", [`${running(guests).length} / ${guests.length} applications`]);
        c.addClass("vd-hero");
        const line = c.createDiv({ cls: "vd-between" });
        status(line, n.status === "online", n.status === "online" ? "en ligne" : n.status);
        line.createSpan({ cls: "vd-muted", text: `allumé depuis ${duration(n.uptime)}` });
        const box = c.createDiv({ cls: "vd-grid vd-quarters" });
        meter(box, "Processeur", n.cpu ?? NaN);
        usage(box, "Mémoire", n.mem, n.maxmem);
        usage(box, "Disque système", n.disk, n.maxdisk);
      }

    const list = guests.filter((g) => (state === "all" || (state === "on") === (g.status === "running")) && matches(q, g.name, g.vmid, guestType(g)));
    heading(el, "Applications", plural(list.length, "conteneur ou VM", "conteneurs et VM"));
    if (!list.length) muted(el, q.trim() || state !== "all" ? "Aucun résultat." : "Aucune application.");
    const box = grid(el, "vd-wide");
    for (const g of list) {
      const on = g.status === "running";
      const c = card(box, g.name, isVm(g) ? "monitor" : "box", "", [`${guestType(g)} ${g.vmid ?? ""}`.trim()]);
      const line = c.createDiv({ cls: "vd-between" });
      status(line, on, on ? "en marche" : g.status === "stopped" ? "arrêté" : g.status);
      if (!on) continue;
      line.createSpan({ cls: "vd-muted", text: `depuis ${duration(g.uptime)}` });
      meter(c, "CPU", g.cpu ?? NaN);
      usage(c, "Mémoire", g.mem, g.maxmem);
      if (g.disk > 0) usage(c, "Disque", g.disk, g.maxdisk); // Proxmox gives 0 for a VM
      if (typeof g.netin === "number") {
        const net = c.createDiv({ cls: "vd-counts", attr: { "aria-label": "Réseau depuis le démarrage" } });
        for (const [name, n] of [["arrow-down", g.netin], ["arrow-up", g.netout]]) {
          const item = net.createSpan({ cls: "vd-count" });
          icon(item, name);
          item.createSpan({ cls: "vd-num", text: bytes(n) });
        }
      }
    }

    if (!q.trim()) {
      heading(el, "Stockage");
      const pools = grid(el, "vd-wide");
      for (const x of array(px.storage)) {
        const c = card(pools, x.name, "hard-drive", "", [x.kind]);
        usage(c, "Utilisé", x.disk, x.maxdisk);
        if (x.maxdisk > 0) c.createDiv({ cls: "vd-muted", text: `${bytes(x.maxdisk - x.disk)} libres` });
      }
    }
  }

  const ts = s.tailscale, mesh = peers(fast).filter((p) => matches(q, p.name, p.os));
  heading(el, "Tailscale", ok(ts) ? join(ts.state !== "Running" && ts.state, `${mesh.filter((p) => p.online).length} / ${mesh.length} en ligne`) : "");
  if (!usable(el, ts)) return;
  if (!mesh.length) return void muted(el, "Aucun résultat.");
  table(el, ["Appareil", "Système", "État", "Rôle"], mesh.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)).map((p) => [
    (td) => {
      const name = td.createDiv({ cls: "vd-card-head" });
      icon(name, p.os === "android" || p.os === "iOS" || p.os === "ios" ? "smartphone" : "laptop");
      name.createSpan({ cls: "vd-name", text: p.name });
    },
    p.os ?? "—",
    (td) => status(td, p.online, p.online ? "en ligne" : "hors ligne"),
    (td) => (p.exit_node || p.exit_node_active ? pill(td, p.exit_node_active ? "nœud de sortie utilisé" : "nœud de sortie", p.exit_node_active ? "vd-pill-accent" : "") : td.setText("—")),
  ]));
}

const DRAW = { overview: drawOverview, ai: drawAi, github: drawGithub, devices: drawDevices, server: drawServer };
const TOOLS = { ai: drawAiFilters, github: githubTools, server: serverTools };

// --- view ------------------------------------------------------------------

class HubView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.ui = { section: "overview", range: "7", metric: "output", github: "all", sort: "recent", guests: "all", collapsed: false };
    this.query = { github: "", server: "" };
    this.model = ""; // filter of the AI view; not saved, a hidden filter would surprise after a restart
    this.monitor = "";
    this.scroll = {};
    this.opened = {}; // not "open": Obsidian calls view.open() to show the tab
    this.bindKeys();
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "Hub"; }
  getIcon() { return LOGO; }
  get data() { return this.plugin.data; }
  getState() { return { ...super.getState(), ...this.ui }; }

  /** Obsidian only uses this scope while the Hub is the active tab. */
  bindKeys() {
    this.scope = new Scope(this.app.scope);
    const on = (key, run, modifiers = []) =>
      this.scope.register(modifiers, key, (e) => {
        if (e.target?.closest?.("input:not([type='range']), textarea, select, [contenteditable='true']")) return;
        if (!e.repeat) run();
        return false;
      });
    const find = () => this.tools.querySelector(".vd-search input")?.select();
    Object.keys(SECTIONS).forEach((id, i) => {
      on(String(i + 1), () => this.go(id));
      on(String(i + 1), () => this.go(id), ["Shift"]); // French keyboards type digits with Shift
    });
    on("r", () => this.collectNow());
    on("/", find);
    on("/", find, ["Shift"]); // Swiss and French keyboards type / with Shift
  }

  async collectNow() {
    const { plugin } = this;
    if (plugin.collecting) return;
    if (plugin.collector()) return plugin.collect(SECTIONS[this.ui.section].slow ? ["--slow"] : []);
    await plugin.refresh();
    new Notice("Données relues.");
  }

  async setState(state, result) {
    const choices = { section: SECTIONS, range: RANGES, metric: METRICS, github: GITHUB_TABS, sort: REPO_SORTS, guests: GUEST_TABS };
    for (const [key, set] of Object.entries(choices))
      if (typeof state?.[key] === "string" && Object.hasOwn(set, state[key])) this.ui[key] = state[key];
    if (typeof state?.collapsed === "boolean") this.ui.collapsed = state.collapsed;
    await super.setState(state, result);
    if (this.body) this.draw();
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass("vd", "vd-hub");
    this.nav = root.createEl("nav", { cls: "vd-nav", attr: { "aria-label": "Sections du Hub" } });
    const main = root.createDiv({ cls: "vd-main" });
    this.header = main.createEl("header", { cls: "vd-header" });
    this.tools = main.createDiv({ cls: "vd-tools" });
    this.body = main.createDiv({ cls: "vd-body" });
    // Not the header: its menu button already toggles the menu.
    for (const zone of [this.tools, this.body]) zone.addEventListener("pointerdown", () => root.removeClass("vd-nav-open"));
    this.plugin.screens.add(this);
    this.draw();
    this.plugin.refresh();
  }

  async onClose() {
    this.plugin.screens.delete(this);
  }

  /** Called by the plugin when data changed. */
  update() {
    this.drawNav();
    this.drawHeader();
    this.drawTools(true);
    if (this.sliding) this.late = true;
    else this.drawBody();
  }

  /** The pointer left a slider: draw what arrived in the meantime. */
  release() {
    this.sliding = false;
    if (this.late) this.drawBody();
    this.late = false;
  }

  draw() {
    this.contentEl.toggleClass("vd-nav-collapsed", this.ui.collapsed);
    this.drawNav();
    this.drawHeader();
    this.drawTools();
    this.drawBody();
  }

  /** Fills a zone again, then puts back keyboard focus and scroll positions. */
  redraw(zone, fill) {
    const box = createDiv();
    try {
      fill(box);
    } catch (e) {
      console.error("vault-dashboards", e);
      muted(box, `Données illisibles : ${e.message}`);
    }
    const active = document.activeElement;
    const key = zone.contains(active) ? active.dataset.key : null;
    for (const el of zone.querySelectorAll("[data-scroll]")) this.scroll[el.dataset.scroll] = el.scrollTop;
    zone.replaceChildren(...box.childNodes);
    for (const el of zone.querySelectorAll("[data-scroll]")) el.scrollTop = this.scroll[el.dataset.scroll] ?? 0;
    if (key) [...zone.querySelectorAll("[data-key]")].find((el) => el.dataset.key === key)?.focus({ preventScroll: true });
  }

  drawNav() {
    const { data, ui } = this;
    const guests = data.fast?.server?.proxmox?.guests, screens = array(data.fast?.devices?.monitors).length;
    const badges = {
      overview: [alerts(data).length, "à regarder"],
      ai: [new Set(aiRows(data.slow).map((r) => r.model)).size, "modèles"],
      github: [sum(githubAccounts(data.slow), (a) => a.next.count), "à faire ensuite"],
      devices: [screens, "écrans"],
      server: [guests && `${running(guests).length}/${guests.length}`, "applications actives"],
    };
    this.redraw(this.nav, (root) => {
      const brand = root.createDiv({ cls: "vd-brand" });
      icon(brand, LOGO, "vd-logo");
      brand.createSpan({ cls: "vd-wordmark", text: "HUB" });
      const [dot, label] = hubStatus(data, this.plugin.collecting);
      brand.createSpan({ cls: `vd-pulse ${dot}`, attr: { role: "img", "aria-label": label } });
      const list = root.createDiv({ cls: "vd-nav-list", attr: { "data-scroll": "nav" } });
      for (const [id, s] of Object.entries(SECTIONS)) {
        const [badge, hint] = badges[id];
        const b = button(list, { text: s.label, icon: s.icon, key: `nav:${id}`, cls: "vd-nav-item", label: badge ? `${s.label}, ${badge} ${hint}` : s.label }, () => this.go(id));
        if (ui.section === id) b.setAttribute("aria-current", "page");
        if (badge) b.createSpan({ cls: "vd-badge", text: String(badge) });
      }
      const keys = root.createDiv({ cls: "vd-keys" });
      for (const [key, text] of KEYS) {
        const hint = keys.createSpan();
        hint.createEl("kbd", { text: key });
        hint.createSpan({ text });
      }
    });
  }

  drawHeader() {
    const { ui, data, plugin } = this, { slow } = SECTIONS[ui.section];
    const newest = data.slow.map((s) => s.updated_at).sort((a, b) => time(b) - time(a))[0];
    const stamp = slow ? newest : data.fast?.updated_at;
    this.redraw(this.header, (el) => {
      button(el, { icon: "panel-left", key: "menu", label: "Afficher ou réduire le menu" }, () => this.toggleNav());
      el.createEl("h2", { cls: "vd-title", text: SECTIONS[ui.section].label });
      el.createDiv({ cls: "vd-grow" });
      const age = el.createSpan({ cls: "vd-muted vd-stamp", attr: { "aria-label": when(stamp) } });
      // Slow files are only written when a value changes, so their date is not a "last check".
      if (stamp) age.createSpan({ cls: "vd-stamp-word", text: slow ? "Dernier changement " : "Mis à jour " });
      age.appendText(stamp ? ago(stamp) : "Jamais collecté");
      button(el, { icon: "refresh-cw", key: "refresh", label: "Actualiser", disabled: plugin.collecting, cls: plugin.collecting ? "vd-busy" : "" }, () => this.collectNow());
    });
  }

  /** keepField: the search field stays in place, so that a data change never interrupts typing. */
  drawTools(keepField = false) {
    const fill = TOOLS[this.ui.section];
    this.tools.toggleClass("vd-hidden", !fill);
    const field = keepField ? this.tools.querySelector(".vd-search") : null;
    if (field?.contains(document.activeElement)) {
      const box = createDiv();
      fill(box, this);
      while (field.nextSibling) field.nextSibling.remove();
      field.after(...[...box.childNodes].slice(1)); // the field is always first
      return;
    }
    this.redraw(this.tools, (el) => fill?.(el, this));
  }

  drawBody() {
    const { section } = this.ui;
    this.redraw(this.body, (el) => DRAW[section](el.createDiv({ cls: "vd-scroll vd-page", attr: { "data-scroll": section } }), this));
  }

  set(patch) {
    Object.assign(this.ui, patch);
    this.draw();
    this.app.workspace.requestSaveLayout();
  }

  // Only the results are redrawn: replacing the field would break accents typed with dead keys.
  setQuery(section, text) {
    this.query[section] = text;
    this.drawBody();
    this.body.querySelector("[data-scroll]").scrollTop = 0;
  }

  filterModel(name) {
    this.model = this.model === name ? "" : name;
    this.drawTools();
    this.drawBody();
  }

  pickMonitor(name) {
    this.monitor = name;
    this.drawBody();
  }

  go(section) {
    this.contentEl.removeClass("vd-nav-open");
    if (this.plugin.ticked.size) {
      this.plugin.ticked.clear();
      this.plugin.refresh();
    }
    this.set({ section });
  }

  toggleNav() {
    if (this.contentEl.clientWidth < NARROW_PX) this.contentEl.toggleClass("vd-nav-open", !this.contentEl.hasClass("vd-nav-open"));
    else this.set({ collapsed: !this.ui.collapsed });
  }

  /** A block that stays open or closed across redraws. label: text, or a function that fills the summary. */
  details(el, key, label, forced = false) {
    const d = el.createEl("details", { cls: "vd-details" });
    d.open = forced || (this.opened[key] ?? false);
    const s = d.createEl("summary");
    if (typeof label === "function") label(s);
    else s.setText(label);
    s.dataset.key = `details:${key}`;
    s.addEventListener("click", () => (this.opened[key] = !d.open));
    return d;
  }

  /** Collected content is untrusted: only web links may leave Obsidian. */
  openUrl(link) {
    const url = webUrl(link);
    if (url) window.open(url, "_blank", "noopener");
    else new Notice("Lien non valide.");
  }

  async openNote(path) {
    const file = this.app.vault.getFileByPath(path);
    if (file) await this.app.workspace.getLeaf("tab").openFile(file);
    else new Notice("Fichier introuvable.");
  }
}

/** ```vault-dashboard blocks: one line of figures and a way into the Hub. */
class CompactBlock extends MarkdownRenderChild {
  constructor(el, plugin, section) {
    super(el);
    this.plugin = plugin;
    this.section = section;
  }

  onload() {
    this.plugin.screens.add(this);
    this.update();
    this.plugin.refresh();
  }

  onunload() {
    this.plugin.screens.delete(this);
  }

  update() {
    const el = this.containerEl, { section, plugin } = this;
    el.empty();
    const box = el.createDiv({ cls: "vd vd-compact" });
    if (!Object.hasOwn(SECTIONS, section)) {
      muted(box, `Dashboard inconnu : « ${section} ». Choix : ${Object.keys(SECTIONS).join(", ")}.`);
      return;
    }
    const ids = section === "overview" ? ["ai", "github", "devices", "server"] : [section];
    tiles(box, ids.map((id) => {
      const [label, value, detail] = summary(plugin.data, id);
      return { label, value, detail, onClick: () => plugin.openHub(id) };
    }));
    button(box, { text: `Ouvrir « ${SECTIONS[section].label} » dans le Hub`, icon: LOGO }, () => plugin.openHub(section));
  }
}

// --- settings --------------------------------------------------------------

class HubSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl: el, plugin } = this;
    el.empty();
    const field = (key, name, desc, { read = (v) => v.trim(), show = String } = {}) =>
      new Setting(el).setName(name).setDesc(desc).addText((t) =>
        t.setPlaceholder(String(DEFAULTS[key])).setValue(show(plugin.settings[key])).onChange((v) => plugin.changeSetting(key, read(v))));
    field("dataFolder", "Dossier des données", "Dossier du coffre où le collecteur écrit ses fichiers JSON.", { read: (v) => v.trim() || DEFAULTS.dataFolder });
    field("collectorBinary", "Programme du collecteur", "Nom de la commande, ou chemin complet (~ accepté). Le bouton « Actualiser » le lance sur cet ordinateur.", { read: (v) => v.trim() || DEFAULTS.collectorBinary });
    field("nextNotesFolder", "Dossier des notes « Next »", "Les tâches ouvertes des notes dont le nom finit par « Next » sont affichées. Vide : désactivé.");
    field("feedbackFolders", "Dossiers des retours", "Dossiers de notes et de PDF, séparés par des virgules. Vide : désactivé.", { read: folders, show: (v) => folders(v).join(", ") });
    field("refreshIntervalSec", "Relire les données toutes les (secondes)", `Au moins ${MIN_REFRESH_SEC} secondes.`, { read: (v) => Number(v) || DEFAULTS.refreshIntervalSec });
  }
}

// --- plugin ----------------------------------------------------------------

module.exports = class VaultDashboards extends Plugin {
  async onload() {
    this.screens = new Set();
    this.data = { slow: [], fast: null, next: [], feedback: [] };
    this.collecting = false;
    this.ticked = new Set(); // tasks changed in the Hub since the section was opened
    this.sound = { pending: 0, patch: {}, timers: {}, queue: Promise.resolve() };
    this.settings = { ...DEFAULTS, ...(await this.loadData()) };

    addIcon(LOGO, LOGO_SVG);
    this.registerView(VIEW_TYPE, (leaf) => new HubView(leaf, this));
    this.addSettingTab(new HubSettingTab(this.app, this));
    this.addRibbonIcon(LOGO, "Ouvrir le Hub", () => this.openHub());
    this.addCommand({
      id: "open-hub", name: "Ouvrir le Hub",
      hotkeys: [{ modifiers: ["Ctrl"], key: " " }],
      callback: () => this.openHub(),
    });
    this.registerMarkdownCodeBlockProcessor("vault-dashboard", (source, el, ctx) => {
      ctx.addChild(new CompactBlock(el, this, source.trim()));
    });

    const soon = debounce(() => this.refresh(), 300);
    const changed = (file) => inFolder(file.path, this.settings.dataFolder) && soon();
    this.registerEvent(this.app.vault.on("modify", changed));
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on("create", changed));
      this.refresh(true); // the file list is complete only now; read ahead so the Hub opens already filled
    });
    this.applySettings = debounce(async () => {
      await this.saveData(this.settings);
      this.startTimer();
      await this.refresh(true);
    }, 500, true);
    this.startTimer();
    this.register(() => window.clearInterval(this.timer));
  }

  changeSetting(key, value) {
    this.settings[key] = value;
    this.applySettings();
  }

  /** Safety net when a file event is missed; also keeps "il y a 3 min" true. */
  startTimer() {
    window.clearInterval(this.timer);
    const seconds = Math.max(MIN_REFRESH_SEC, Number(this.settings.refreshIntervalSec) || DEFAULTS.refreshIntervalSec);
    this.timer = window.setInterval(() => this.refresh(), seconds * 1000);
  }

  async openHub(section) {
    const { workspace } = this.app;
    let [leaf] = workspace.getLeavesOfType(VIEW_TYPE);
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE, active: true, state: section ? { section } : {} });
    }
    await workspace.revealLeaf(leaf);
    workspace.setActiveLeaf(leaf, { focus: true }); // keyboard shortcuts work at once
    if (section && leaf.view instanceof HubView) leaf.view.go(section);
  }

  notify() {
    for (const s of this.screens) s.update();
  }

  // Reading ---------------------------------------------------------------

  async refresh(ahead = false) {
    if (!ahead && !this.screens.size) return;
    const folder = normalizePath(this.settings.dataFolder);
    const [slow, fast, next] = await Promise.all([this.readSlow(folder), this.readJson(`${folder}/fast-local.json`), this.readNext()]);
    const data = { slow, fast, next, feedback: this.feedback() };
    const key = JSON.stringify([data, isLate(fast), localDay()]);
    if (key === this.key) {
      for (const s of this.screens) s.drawHeader?.(); // unchanged: only the age of the data moves
      return;
    }
    this.key = key;
    this.data = data;
    this.notify();
  }

  /** null: the file does not exist here, or cannot be used. */
  async readJson(path) {
    const { adapter } = this.app.vault;
    try {
      if (!(await adapter.exists(path))) return null;
      const value = JSON.parse(await adapter.read(path));
      return value && typeof value === "object" ? value : null;
    } catch (e) {
      console.error("vault-dashboards", path, e);
      return null;
    }
  }

  async readSlow(folder) {
    try {
      const { files } = await this.app.vault.adapter.list(folder);
      const slow = files.filter((f) => /\/slow-[^/]+\.json$/.test(f) && !f.includes("sync-conflict")).sort();
      return (await Promise.all(slow.map((f) => this.readJson(f)))).filter(Boolean);
    } catch {
      return []; // no data folder on this device
    }
  }

  /** Open tasks of the "<Project> Next.md" notes, and those just ticked in the Hub, so that a wrong click can be undone. */
  async readNext() {
    const folder = this.settings.nextNotesFolder.trim();
    if (!folder) return [];
    const notes = this.app.vault.getMarkdownFiles().filter((f) => inFolder(f.path, folder) && f.name.endsWith(" Next.md"));
    const out = await Promise.all(notes.map(async (f) => {
      const text = await this.app.vault.cachedRead(f).catch(() => "");
      const lines = text.split("\n");
      const tasks = lines.flatMap((raw, line) => {
        const m = raw.match(TASK);
        if (!m || (m[2] !== " " && !this.ticked.has(`${f.path}\n${m[3]}`))) return [];
        const shown = m[3].replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|`/g, "");
        const same = linesLike(lines, raw);
        return [{ text: shown, raw, line, nth: same.indexOf(line), count: same.length, done: m[2] !== " " }];
      });
      return { name: f.name.replace(/ Next\.md$/, ""), path: f.path, tasks };
    }));
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Ticks or unticks one line of a note. The line must still be exactly the one on screen. */
  async toggleTask(path, { raw, nth, count, done }) {
    const file = this.app.vault.getFileByPath(path);
    let found = false;
    try {
      if (file) await this.app.vault.process(file, (text) => {
        const lines = text.split("\n");
        // Lines may have moved since the note was read; identical ones are told apart by their order.
        const same = linesLike(lines, raw), at = same.length === count ? same[nth] : -1;
        found = at >= 0;
        if (!found) return text;
        lines[at] = raw.replace(TASK, (all, start, mark) => `${start}${done ? " " : "x"}${all.slice(start.length + mark.length)}`);
        return lines.join("\n");
      });
    } catch (e) {
      console.error("vault-dashboards", e);
      found = false;
    }
    if (found) this.ticked.add(`${path}\n${raw.match(TASK)[3]}`);
    else new Notice("La note a changé : tâche non modifiée.");
    this.key = null;
    await this.refresh();
  }

  feedback() {
    const wanted = folders(this.settings.feedbackFolders);
    if (!wanted.length) return [];
    return this.app.vault.getFiles()
      .filter((f) => wanted.some((d) => inFolder(f.path, d)) && /^(md|pdf)$/.test(f.extension) && !f.name.endsWith("(hub).md"))
      .map((f) => ({ name: f.basename, path: f.path, folder: f.parent?.name ?? "", pdf: f.extension === "pdf", day: f.name.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "" }))
      .sort((a, b) => b.day.localeCompare(a.day) || a.name.localeCompare(b.name));
  }

  // Collector (desktop only) ----------------------------------------------

  /** Full path of the program, or null. A desktop launcher often starts Obsidian without ~/.local/bin in PATH. */
  collector() {
    if (!Platform.isDesktopApp) return null;
    const path = require("path"), home = require("os").homedir();
    const name = this.settings.collectorBinary.trim().replace(/^~(?=\/)/, home);
    const found = path.isAbsolute(name) ? [name]
      : /[\\/]/.test(name) || !name ? []
      : [...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean), path.join(home, ".local/bin")].map((dir) => path.join(dir, name));
    return found.find((p) => require("fs").existsSync(p)) ?? null;
  }

  run(bin, args, seconds) {
    return new Promise((done, fail) =>
      require("child_process").execFile(bin, args, { timeout: seconds * 1000 }, (e) => (e ? fail(e) : done())));
  }

  /** The last value wins: a moving slider sends one command per pause. */
  setVolume(id, pct) {
    const { timers } = this.sound;
    if (timers[id]) window.clearTimeout(timers[id]);
    else this.sound.pending++;
    timers[id] = window.setTimeout(() => {
      delete timers[id];
      this.sound.pending--;
      this.setSound(["--audio-volume", String(id), String(pct)]);
    }, 150);
  }

  /** Sound commands run one after the other, also during a collection. The screen keeps the wanted values until the last one ends. */
  setSound(args) {
    const { sound } = this, bin = this.collector();
    sound.pending++;
    sound.queue = sound.queue.then(async () => {
      try {
        if (!bin) throw new Error("no collector");
        await this.run(bin, args, 10);
      } catch (e) {
        console.warn("vault-dashboards", e);
        new Notice("Le réglage du son n'a pas été appliqué.");
      }
      if (--sound.pending) return;
      for (const id of Object.keys(sound.patch)) delete sound.patch[id];
      this.key = null;
      await this.refresh();
    });
  }

  async collect(args) {
    const bin = this.collector();
    if (this.collecting || !bin) return;
    this.collecting = true;
    this.notify();
    try {
      await this.run(bin, args, 120);
    } catch (e) {
      console.error("vault-dashboards", e);
      new Notice(e.killed ? "La collecte a dépassé 2 minutes." : "La collecte a échoué. Détails dans la console.");
    } finally {
      this.collecting = false;
      this.key = null;
      await this.refresh();
    }
  }
};
