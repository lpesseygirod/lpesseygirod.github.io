// arbbot dashboard front end. No build step, no dependencies.
// Data from the API is inserted with textContent only (pool/token names are
// on-chain data and must never be treated as HTML).

// The chain shown; replaced by /api/status ("chain") on the first refresh.
const CHAIN = { name: "Arbitrum", explorer: "https://arbiscan.io", uniswap: "arbitrum" };
// Uniswap V4 pools are not contracts (they have a 32-byte id, not an address),
// so Arbiscan can't show them; Uniswap's explorer can.
const poolUrl = (id) => (id && id.length === 66 ? `https://app.uniswap.org/explore/pools/${CHAIN.uniswap}/${id}` : `${CHAIN.explorer}/address/${id}`);
const $ = (id) => document.getElementById(id);
// The online demo: the page reads recorded API answers from this folder (set by
// scripts/build_demo.sh), and nothing can be changed. "" = the real dashboard.
const DEMO = document.body.dataset.demo || "";
const REPO = "https://github.com/lpesseygirod/arbbot";
const MAX_FEED = 200, ROWS_SHOWN = 8;
const RANGES = [["24h", "24 hours"], ["7d", "7 days"], ["30d", "30 days"], ["all", "All time"]];
const state = {
  range: "all",
  tab: "feed", showAll: false,
  rows: { feed: [], missed: [], simulations: [], trades: [], events: [] }, // what each log tab shows
  request: 0,
};

// ───────────────────────────── helpers ─────────────────────────────

function add(node, props, children) {
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  node.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
const el = (tag, props = {}, ...children) => add(document.createElement(tag), props, children);
const svgEl = (tag, props = {}, ...children) => add(document.createElementNS("http://www.w3.org/2000/svg", tag), props, children);

const count = (n) => (n ?? 0).toLocaleString();
const usd = (v, digits = 2) => {
  if (v === null || v === undefined || Number.isNaN(v)) return "–";
  const text = Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return (v < 0 && /[1-9]/.test(text) ? "−$" : "$") + text; // never "−$0.00"
};
const signed = (v, digits = 2) => (v > 0 ? "+" : "") + usd(v, digits);
const format = (t, options) => new Date(t * 1000).toLocaleString([], options);
const clock = (t) => format(t, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const day = (t) => format(t, { day: "numeric", month: "short", ...(new Date(t * 1000).getFullYear() !== new Date().getFullYear() && { year: "numeric" }) });
const when = (t) => `${day(t)}, ${format(t, { hour: "2-digit", minute: "2-digit" })}`;
const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
const link = (href, text) => el("a", { href, target: "_blank", rel: "noopener noreferrer", text });
const blockLink = (b) => link(`${CHAIN.explorer}/block/${b}`, `block ${count(b)}`);
const empty = (text) => el("p", { class: "empty", text });

function duration(s) {
  if (s < 60) return `${Math.round(s)} s`;
  const m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d) return `${d} d ${h % 24} h`;
  return h ? `${h} h ${m % 60} min` : `${m} min`;
}

/** "/api/stats?range=7d" -> "stats-7d.json": the file name `arbbot demo-export` gives that answer. */
function demoFile(path) {
  const u = new URL(path, location.href), q = u.searchParams;
  return [u.pathname.split("/").pop(), q.get("kind"), q.get("range")].filter(Boolean).join("-") + ".json";
}
const now = () => (DEMO ? state.recordedAt : Date.now() / 1000);

async function api(path) {
  const r = await fetch(DEMO ? DEMO + demoFile(path) : path, { cache: "no-store" });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}
async function control(body) {
  if (DEMO) throw new Error("this is a recorded demo");
  const r = await fetch("/api/control", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Arbbot": "1" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(await r.text());
  renderStatus(await r.json());
}

/** columns: [heading, cell(row), class]. The heading is also stored on each cell: phones show it there. */
function table(columns, rows, emptyText) {
  if (!rows.length) return empty(emptyText);
  return el("table", {},
    el("thead", {}, el("tr", {}, columns.map(([h, , c]) => el("th", { class: c, scope: "col", text: h })))),
    el("tbody", {}, rows.map((r) => el("tr", {}, columns.map(([h, cell, c]) => el("td", { class: c, "data-h": h }, cell(r)))))));
}

// ───────────────────────────── status ─────────────────────────────

const STATES = {
  running: ["●", "Running"], paused: ["❚❚", "Paused"], killed: ["■", "Stopped"], error: ["▲", "Problem"],
  offline: ["○", "Offline"], stopped: ["○", "Stopped"], starting: ["◌", "Starting"],
};

/** What to tell the user when the bot is not simply running. */
function noticeFor(s) {
  if (s.state === "offline" || s.state === "stopped") {
    const chain = CHAIN.uniswap === "bnb" ? "--chain bsc " : "";
    return ["The bot isn't running, so these numbers are not live. Start it in a terminal: ", el("code", { text: `uv run python -m arbbot ${chain}run` })];
  }
  if (s.kill || s.state === "killed") return ["Stopped by the kill switch. It stays stopped until you reset it."];
  if (s.state === "paused") return [s.paused ? "Paused. Press Start to continue." : `Paused by the bot: ${s.message}. Press Start to continue.`];
  if (s.state === "error") return [`The bot hit a problem and is trying again: ${s.message}`];
  return [];
}

function renderStatus(s) {
  if (s.chain) Object.assign(CHAIN, s.chain);
  document.querySelectorAll(".chain-name").forEach((e) => (e.textContent = CHAIN.name));
  if (DEMO) return renderDemoStatus(s);
  const live = s.mode === "LIVE", [icon, name] = STATES[s.state] || ["●", s.state];
  document.body.dataset.mode = s.mode;
  document.body.dataset.state = s.state;
  document.title = `${live ? "LIVE" : "Simulation"} · ${name} · ArbBot`;
  $("mode").textContent = live ? "LIVE: real money" : "Simulation: no real money";
  $("state-icon").textContent = icon;
  $("state-text").textContent = name;
  $("state-age").textContent = s.heartbeat_age_s == null || s.heartbeat_age_s < 15 ? "" : `· last seen ${duration(s.heartbeat_age_s)} ago`;
  const notice = noticeFor(s);
  $("notice").replaceChildren(...notice);
  $("notice").hidden = !notice.length;

  $("s-chain").textContent = CHAIN.name;
  $("s-block").textContent = s.block ? count(s.block) : "–";
  $("s-pools").textContent = s.pools ?? "–";
  $("s-scan").textContent = s.scan_ms ? `${Math.round(s.scan_ms)} ms` : "–";
  $("s-latency").textContent = s.rpc_latency_ms ? `${Math.round(s.rpc_latency_ms)} ms` : "–";
  $("wallet-box").hidden = !live;
  if (live) $("s-wallet").textContent = s.wallet_eth != null ? `${s.wallet_eth.toFixed(4)} ETH` : "–";

  // The circuit breaker pauses the bot without the "paused" control: Start must still work then.
  const paused = s.paused || s.state === "paused";
  $("btn-start").hidden = !paused || s.kill;
  $("btn-pause").hidden = paused || s.kill || ["offline", "stopped"].includes(s.state);
  $("btn-kill").parentElement.hidden = s.kill;
  $("btn-reset").hidden = !s.kill;
  renderTradeSettings(s.trade_settings);
  renderEdges(s.best_edges || {});
}

/** The demo has no running bot: say what it is, and show the bot as it was when recorded. */
function renderDemoStatus(s) {
  state.recordedAt = s.recorded_at;
  document.body.dataset.mode = "SIMULATION";
  document.body.dataset.state = "running"; // the picture looks as it did then
  document.title = "ArbBot · demo";
  $("mode").textContent = "Simulation: no real money";
  $("state-icon").textContent = "●";
  $("state-text").textContent = `Recorded ${day(s.recorded_at)}`;
  $("notice").replaceChildren(`A recording of the real bot, made on ${day(s.recorded_at)} ${format(s.recorded_at, { year: "numeric" })}. `,
    "The buttons are off here. ", link(REPO, "Code and findings on GitHub"));
  $("notice").hidden = false;
  document.querySelector(".controls").hidden = true;
  $("btn-council-reset").hidden = true;
  for (const [id, v] of [["s-chain", CHAIN.name], ["s-block", count(s.block)], ["s-pools", s.pools], ["s-scan", `${Math.round(s.scan_ms)} ms`], ["s-latency", `${Math.round(s.rpc_latency_ms)} ms`]]) $(id).textContent = v;
  renderTradeSettings(s.trade_settings);
  tradeInputs().forEach((i) => (i.disabled = true));
  document.querySelectorAll("#trade-form button").forEach((b) => (b.disabled = true));
  tradeMessage("These were the settings when the demo was recorded.");
  renderEdges(s.best_edges || {});
}

// ───────────────────────────── trade settings ─────────────────────────────

const tradeInputs = () => [...document.querySelectorAll("#trade-form input")];

function renderTradeSettings(settings) {
  state.trade = settings;
  for (const input of tradeInputs()) {
    const s = settings[input.dataset.key];
    if (!input.hasAttribute("data-edited")) input.value = s.value; // never overwrite what is being typed
    const unit = input.dataset.key.endsWith("_usd") ? (v) => `$${v.toLocaleString()}` : (v) => `${v}%`;
    input.nextElementSibling.textContent =
      s.custom ? `set by you · default ${unit(s.default)}`
        : s.value !== s.default ? `lowered by the bot · default ${unit(s.default)}` : "default";
  }
}

function tradeMessage(text, error = false) {
  $("trade-msg").textContent = text;
  $("trade-msg").classList.toggle("error", error);
}

async function sendTradeSettings(body, done) {
  try {
    await control(body);
  } catch (err) {
    return tradeMessage(`Not saved: ${err.message}`, true);
  }
  // Saved: show the values in use again.
  tradeInputs().forEach((i) => { i.removeAttribute("data-edited"); i.removeAttribute("aria-invalid"); });
  renderTradeSettings(state.trade);
  tradeMessage(done);
  refreshAll(); // the review shows the smallest trade too
}

function saveTradeSettings(e) {
  e.preventDefault();
  const body = { action: "set_trading" }, now = {};
  for (const input of tradeInputs()) {
    const v = input.valueAsNumber, bad = !Number.isFinite(v) || !input.validity.valid;
    input.setAttribute("aria-invalid", bad);
    if (bad) {
      input.focus();
      const range = `${Number(input.min).toLocaleString()} to ${Number(input.max).toLocaleString()}`;
      return tradeMessage(`${input.labels[0].textContent}: enter a number from ${range}.`, true);
    }
    now[input.dataset.key] = v;
    // Send only what changed, so the other settings keep following the config.
    if (v !== state.trade[input.dataset.key].value) body[input.dataset.key] = v;
  }
  if (now.min_trade_usd >= now.max_trade_usd) return tradeMessage("The smallest trade must be below the largest trade.", true);
  if (Object.keys(body).length === 1) return tradeMessage("Nothing to save: these values are already in use.");
  sendTradeSettings(body, "Saved. The bot uses these from its next scan.");
}

// ───────────────────────────── charts ─────────────────────────────

const tooltip = $("tooltip");
function showTip(x, y, title, rows) {
  tooltip.replaceChildren(el("b", { text: title }), ...rows.map(([k, v]) => el("div", {}, el("span", { text: k }), el("strong", { text: v }))));
  tooltip.hidden = false;
  const w = tooltip.offsetWidth, h = tooltip.offsetHeight;
  tooltip.style.left = `${Math.max(6, x + 14 + w > innerWidth - 6 ? x - w - 14 : x + 14)}px`;
  tooltip.style.top = `${Math.max(6, y + 14 + h > innerHeight - 6 ? y - h - 14 : y + 14)}px`;
}

/** Makes a chart readable by mouse and keyboard: one tab stop, arrow keys walk its `n` points.
 *  at(i) = x position, pick(x) = point under x, tip(i) = [title, rows], focus(i | null) = highlight. */
function explore(svg, { n, at, pick, tip, focus }) {
  let current = 0;
  const show = (i, x, y) => { current = i; focus(i); showTip(x, y, ...tip(i)); };
  const hide = () => { tooltip.hidden = true; focus(null); };
  const step = (d) => {
    const r = svg.getBoundingClientRect(), i = (current + d + n) % n;
    show(i, r.left + at(i), r.top + r.height / 3);
  };
  svg.setAttribute("tabindex", 0);
  svg.addEventListener("pointermove", (e) => show(Math.min(n - 1, Math.max(0, pick(e.clientX - svg.getBoundingClientRect().left))), e.clientX, e.clientY));
  svg.addEventListener("pointerleave", hide);
  svg.addEventListener("blur", hide);
  svg.addEventListener("focus", () => svg.matches(":focus-visible") && step(0));
  svg.addEventListener("keydown", (e) => {
    const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (d) { e.preventDefault(); step(d); } else if (e.key === "Escape") hide();
  });
}
/** Don't redraw a chart someone is reading: its tooltip would vanish. */
const inUse = (box) => box.matches(":hover, :focus-within") && box.querySelector("svg") && !tooltip.hidden;

function niceTicks(min, max, count = 4) {
  if (min === max) { max = min + 1; }
  const step0 = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0);
  // Start at or below min and END AT OR ABOVE max, so every value fits inside the axis.
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 1e-9; v += step) ticks.push(+v.toFixed(10));
  return ticks;
}

/** Chart area with horizontal grid lines; returns the svg and its scales. */
function frame(box, height, values, fmt, label) {
  const W = box.clientWidth || 400, H = height, left = 54, right = 8, top = 24, bottom = H - 26;
  const t = niceTicks(Math.min(...values), Math.max(...values), 3), lo = t[0], hi = t[t.length - 1];
  const y = (v) => bottom - ((bottom - top) * (v - lo)) / (hi - lo);
  const svg = svgEl("svg", { height: H, role: "img", "aria-label": label });
  for (const v of t) {
    svg.append(svgEl("line", { x1: left, x2: W - right, y1: y(v), y2: y(v), stroke: "var(--hair)" }),
      svgEl("text", { x: left - 8, y: y(v) + 5, "text-anchor": "end", text: fmt(v) }));
  }
  box.replaceChildren(svg);
  return { svg, W, H, left, right, top, bottom, y };
}

/** A value that only changes at trades. points = [[time, value], …]; starts at `start` = [time, value]. */
function stepChart(box, points, start, name) {
  if (inUse(box)) return;
  const end = Math.max(now(), start[0] + 60), last = points.length ? points[points.length - 1][1] : start[1];
  const values = [start[1], ...points.map((p) => p[1])];
  if (values.every((v) => v === start[1])) values.push(start[1] + 1); // a flat line still needs a scale
  const { svg, W, H, left, right, top, bottom, y } = frame(box, 230, values, (v) => usd(v, 0), `${name}: from ${usd(start[1])} to ${usd(last)}.`);
  const x = (t) => left + ((W - left - right) * (t - start[0])) / (end - start[0]);
  const path = `M${x(start[0])},${y(start[1])}` + points.map(([t, v]) => `H${x(t)}V${y(v)}`).join("") + `H${x(end)}`;
  svg.append(
    svgEl("path", { d: `${path}V${y(start[1])}Z`, fill: "var(--sand)" }),
    svgEl("line", { x1: left, x2: W - right, y1: y(start[1]), y2: y(start[1]), stroke: "var(--ink)", "stroke-dasharray": "4 4" }),
    svgEl("path", { d: path, fill: "none", stroke: "var(--ink)", "stroke-width": 2 }),
    svgEl("text", { x: W - right, y: y(last) - 8, "text-anchor": "end", "font-weight": 700, text: `now ${usd(last)}` }),
    svgEl("text", { x: left, y: H - 6, text: day(start[0]) }),
    svgEl("text", { x: W - right, y: H - 6, "text-anchor": "end", text: "now" }));
  const cross = svgEl("line", { y1: top, y2: bottom, stroke: "var(--ink)", visibility: "hidden" });
  svg.append(cross);
  const N = 100, time = (i) => start[0] + ((end - start[0]) * i) / (N - 1);
  explore(svg, {
    n: N, at: (i) => x(time(i)), pick: (px) => Math.round(((px - left) / (W - left - right)) * (N - 1)),
    focus: (i) => add(cross, i === null ? { visibility: "hidden" } : { x1: x(time(i)), x2: x(time(i)), visibility: "visible" }, []),
    tip: (i) => [when(time(i)), [[name, usd(points.filter((p) => p[0] <= time(i)).pop()?.[1] ?? start[1])]]],
  });
}

/** One bar per item: {label, value, flag, tip}. A flag marks a bar worth noticing, with its number. */
function barChart(box, items, fmt, label, emptyText) {
  if (inUse(box)) return;
  if (!items.length) return box.replaceChildren(empty(emptyText));
  const { svg, W, H, left, right, top, bottom, y } = frame(box, 220, [0, ...items.map((i) => i.value)], fmt, label);
  const w = (W - left - right) / items.length, x = (i) => left + i * w, bar = Math.min(w * 0.74, 34);
  const every = Math.ceil(66 / w);
  const bars = items.map((item, i) => {
    const mid = x(i) + w / 2, height = item.value ? Math.max(bottom - y(item.value), 2) : 0;
    const rect = svgEl("rect", { x: mid - bar / 2, y: bottom - height, width: bar, height, fill: "var(--mark)" });
    svg.append(rect);
    if (item.flag) {
      const f = Math.max(bottom - height, top); // the flag stands on its bar
      svg.append(svgEl("path", { d: `M${mid},${f}V${f - 20}l12,5l-12,5`, fill: "var(--mag)", stroke: "var(--mag)", "stroke-width": 2 }),
        svgEl("text", { x: mid - 5, y: f - 8, "text-anchor": "end", "font-weight": 700, style: "fill:var(--mag)", text: item.flag }));
    }
    if (i % every === 0) svg.append(svgEl("text", { x: mid, y: H - 6, "text-anchor": "middle", text: item.label }));
    return rect;
  });
  svg.append(svgEl("line", { x1: left, x2: W - right, y1: bottom, y2: bottom, stroke: "var(--ink)", "stroke-width": 1.5 }));
  explore(svg, {
    n: items.length, at: (i) => x(i) + w / 2, pick: (px) => Math.floor((px - left) / w),
    focus: (i) => bars.forEach((r, j) => r.setAttribute("fill", i === j ? "var(--ink)" : "var(--mark)")),
    tip: (i) => items[i].tip,
  });
}

// ───────────────────────────── the picture: every pair against break-even ─────────────────────────────

/** 1 bp = 0.01%, so an edge in bp is also the result in dollars per $10,000 traded. */
function renderEdges(edges) {
  const box = $("edges"), pairs = Object.entries(edges).sort((a, b) => b[1] - a[1]);
  state.edges = edges;
  if (!pairs.length || inUse(box)) return;
  const above = pairs.filter(([, v]) => v >= 0.01).length, [bestPair, best] = pairs[0];
  $("e-answer").textContent = above
    ? `${above * 4 < pairs.length ? "Only " : ""}${above} of ${pairs.length} pairs ${above === 1 ? "is" : "are"} above break-even. The best is ${bestPair}: ${signed(best)}, before gas.`
    : best > -0.005 // rounds to $0.00: neither a win nor a loss worth naming
      ? `No: no pair of ${pairs.length} is above break-even. The closest, ${bestPair}, is right at it.`
      : `No: all ${pairs.length} pairs would lose money. The closest is ${bestPair}: ${usd(best)}.`;

  const W = box.clientWidth, n = pairs.length, w = W / n, LIMIT = 100; // beyond ±$100 a step is cut off
  const clamp = (v) => Math.max(-LIMIT, Math.min(LIMIT, v));
  // One scale for gains and losses, set by the deepest pairs without the last few: one
  // extreme pair must not flatten all others. It is cut off, like a very tall gain.
  const depth = Math.max(30, -clamp(pairs[Math.floor((n - 1) * 0.96)][1]) * 1.15), sea = W < 560 ? 220 : 280, unit = sea / depth;
  const sky = Math.max(56, Math.min(best * unit, 120)), zero = sky + 8, H = zero + sea;
  const y = (v) => Math.min(zero - Math.min(clamp(v) * unit, sky), H + 4);
  const ticks = niceTicks(0, depth, 3).filter((v) => v > 0 && v < depth * 0.96);
  const land = pairs.map(([, v], i) => `${i ? "V" : "M0,"}${y(v)}H${(i + 1) * w}`).join("");
  const text = (x, yy, s, props = {}) => svgEl("text", { x, y: yy, text: s, ...props });

  const svg = svgEl("svg", { height: H, role: "img", "aria-label": `${$("e-answer").textContent} Use the arrow keys to read each pair.` });
  svg.append(svgEl("rect", { x: 0, y: zero, width: W, height: H - zero, fill: "var(--sea)" }));
  ticks.forEach((v, i) => svg.append(svgEl("rect", { x: 0, y: y(-v), width: W, height: H - y(-v), fill: i ? "var(--sea-deep)" : "var(--sea-mid)" })));
  svg.append(
    svgEl("path", { d: `${land}V${H}H0Z`, fill: "var(--sand)" }),
    svgEl("path", { d: land, fill: "none", stroke: "var(--ink)", "stroke-width": 1.5 }),
    svgEl("line", { x1: 0, x2: W, y1: zero, y2: zero, stroke: "var(--ink)", "stroke-width": 1.5 }));
  // The scale is written on the land, where nothing is in its way.
  const margin = parseFloat(getComputedStyle(document.querySelector(".pad")).paddingLeft);
  for (const v of ticks) {
    svg.append(svgEl("line", { x1: 0, x2: W, y1: y(-v), y2: y(-v), stroke: "var(--hair)" }), text(margin, y(-v) - 6, `loses $${v}`));
  }
  svg.append(text(W - margin, zero - 10, W < 560 ? "above: would win" : "above the line: a trade would win", { "text-anchor": "end" }));
  const bx = W * (W < 560 ? 0.3 : 0.5);
  svg.append(
    svgEl("g", { transform: `translate(${bx},${zero})` }, svgEl("g", { class: "buoy" },
      svgEl("path", { d: "M-13,9L-5,-30H5L13,9Q0,14 -13,9Z", fill: "var(--mag)" }),
      svgEl("path", { d: "M-8.4,-13H8.4L10.4,-3H-10.4Z", fill: "#fff" }),
      svgEl("circle", { cx: 0, cy: -37, r: 5, fill: "var(--ink)" }))),
    text(bx + 20, zero - (W < 560 ? 32 : 10), "break-even", { "font-weight": 700 }));
  const mark = svgEl("rect", { width: Math.max(w, 3), fill: "var(--mag)", visibility: "hidden" });
  svg.append(mark);
  explore(svg, {
    n, at: (i) => (i + 0.5) * w, pick: (x) => Math.floor(x / w),
    focus: (i) => {
      if (i === null) return mark.setAttribute("visibility", "hidden");
      const v = y(pairs[i][1]);
      add(mark, { x: i * w, y: Math.min(v, zero), height: Math.max(3, Math.abs(v - zero)), visibility: "visible" }, []);
    },
    tip: (i) => [pairs[i][0], [[pairs[i][1] >= 0 ? "would win, before gas" : "would lose", usd(Math.abs(pairs[i][1]))]]],
  });
  box.replaceChildren(svg);
  $("table-edges").replaceChildren(table([["Pair", (p) => p[0]], ["Per $10,000", (p) => amount(p[1]), "num"]], pairs));
}

// ───────────────────────────── money ─────────────────────────────

/** A dollar amount with its sign, colored when it isn't zero. */
const amount = (v, digits = 2) => el("span", { class: Math.abs(v ?? 0) < 0.5 / 10 ** digits ? "" : v > 0 ? "pos" : "neg", text: usd(v, digits) });
const two = (first, second) => [el("div", {}, first), el("div", { class: "sub" }, second)];

function renderPaper(p) {
  $("w-value").textContent = usd(p.value_usd);
  const trades = `${count(p.trades)} trade${p.trades === 1 ? "" : "s"}`;
  $("w-delta").replaceChildren(
    ...(p.trades ? [el("b", { text: `${signed(p.profit_usd)} (${p.return_pct > 0 ? "+" : ""}${p.return_pct.toFixed(1)}%)` }), ` from ${trades}`] : ["No trade yet"]),
    p.started_at > now() ? ` · counting starts on ${day(p.started_at)}` : ` since ${day(p.started_at)}`);
  $("w-real").textContent = usd(p.real.profit_usd);
  $("w-real-sub").textContent = p.real.trades ? `from ${count(p.real.trades)} real trades` : "No real trades, ever";
  if (!state.paper || !DEMO) state.paper = p; // the demo keeps the recording to recompute from
  const start = $("run-start"), size = $("run-trade"), from = $("run-from"), t = state.trade;
  if (!$("run-form").contains(document.activeElement)) {
    start.value = Math.round(p.start_usd * 100) / 100;
    // An exact size per trade is a smallest trade equal to the largest.
    size.value = t && t.min_trade_usd.value === t.max_trade_usd.value ? t.min_trade_usd.value : "";
  }
  stepChart($("chart-wallet"), p.history, [p.started_at, p.start_usd], "Virtual money");
  $("w-recent").replaceChildren(table([
    ["When", (t) => when(t.t), "t"],
    ["Pair and route", (t) => two(t.pair, t.dexes)],
    ["Borrowed", (t) => usd(t.amount_in_usd, 0), "num"],
    ["Profit", (t) => amount(t.profit_usd), "num"],
  ], p.recent, "None yet: no gap has paid more than the fees and gas."));
}

// ───────────────────────────── results ─────────────────────────────

/** Every gap checked, and where it was lost, down to real trades. */
function renderCountdown(s) {
  const by = s.opportunities_by_status, n = (k) => by[k] || 0;
  const reason = Object.fromEntries(s.missed_breakdown.map((m) => [m.status, m.label]));
  const lost = (k) => [n(k), reason[k]];
  const passed = n("sim_ok"), counted = s.simulations.counted;
  const steps = [
    [s.opportunities_total, "price gaps checked", ["no_gross_profit", "unprofitable_after_costs", "below_min_profit"].map(lost)],
    [n("profitable") + passed + n("sim_failed"), "looked profitable", [lost("sim_failed")]],
    [passed, "passed the test-run", [[Math.max(0, passed - counted), "another route to a gap already counted"]]],
    [counted, "counted as virtual trades", []],
    [s.trades.total, "really traded", []],
  ];
  $("countdown").replaceChildren(...steps.map(([value, label, losses]) => el("li", {},
    el("span", { class: "n num", text: count(value) }), el("b", { text: label }),
    losses.filter(([k]) => k).map(([k, why]) => el("div", { class: "lost" }, el("span", { class: "num", text: `−${count(k)}` }), el("span", { text: why }))))));
}

function bars(box, rows, key, emptyText) {
  if (!rows.length) return box.replaceChildren(empty(emptyText));
  const max = Math.max(...rows.map((r) => r.n));
  box.replaceChildren(el("div", { class: "bars" }, rows.map((r) =>
    el("div", {}, el("span", { text: r[key] }), el("span", { class: "num", text: `${count(r.n)}×` }), el("i", { style: `width:${(r.n / max) * 100}%` })))));
}

function renderStats(s) {
  renderCountdown(s);
  bars($("best-pairs"), s.best_pairs, "pair", "None in this period.");
  bars($("best-dexes"), s.best_dexes, "dexes", "None in this period.");
  state.rows.missed = s.missed;
  $("real-trades").hidden = !s.trades.total;
  $("real-text").textContent = `${count(s.trades.total)} trades: ${signed(s.trades.net_profit_usd)} after ${usd(s.trades.gas_usd)} gas. ${count(s.trades.reverted)} failed.`;
}

/** Gaps per hour for the last day, else per local day. Hours and days without gaps are filled in as 0. */
function gapBuckets(perHour) {
  if (!perHour.length) return [];
  const hourly = state.range === "24h";
  const startOf = (t) => { const d = new Date(t * 1000); d.setHours(hourly ? d.getHours() : 0, 0, 0, 0); return d; };
  const totals = new Map();
  for (const r of perHour) {
    const k = +startOf(r.t), old = totals.get(k) || [0, 0];
    totals.set(k, [old[0] + r.n, old[1] + r.tradeable]);
  }
  const out = [], end = startOf(perHour[perHour.length - 1].t);
  for (const d = startOf(perHour[0].t); d <= end; hourly ? d.setHours(d.getHours() + 1) : d.setDate(d.getDate() + 1)) {
    const [n, good] = totals.get(+d) || [0, 0], t = d / 1000;
    out.push({ label: hourly ? format(t, { hour: "2-digit", minute: "2-digit" }) : day(t), value: n, flag: good || "", good,
      tip: [hourly ? when(t) : day(t), [["Gaps checked", count(n)], ["Looked profitable", count(good)]]] });
  }
  return out;
}

function renderCharts(c) {
  const gaps = gapBuckets(c.per_hour);
  $("gaps-title").textContent = `Gaps checked per ${state.range === "24h" ? "hour" : "day"}`;
  barChart($("chart-gaps"), gaps, (v) => (v >= 1000 ? `${+(v / 1000).toFixed(1)}k` : String(+v.toFixed(1))), "Price gaps checked over time.", "No gaps in this period.");
  $("table-gaps").replaceChildren(table([["When", (g) => g.tip[0]], ["Checked", (g) => count(g.value), "num"], ["Looked profitable", (g) => count(g.good), "num"]],
    gaps.filter((g) => g.value), "No gaps in this period."));

  // Real gas replaces the virtual gas as soon as there is any.
  const real = c.gas_per_day.some((g) => g.real_usd > 0), key = real ? "real_usd" : "sim_usd";
  const gas = c.gas_per_day.map((g) => { const t = Date.parse(`${g.day}T12:00`) / 1000; return { label: day(t), value: g[key], tip: [day(t), [[real ? "Real gas" : "Virtual gas", usd(g[key], 3)]]] }; });
  barChart($("chart-gas"), gas, (v) => usd(v, v && v < 1 ? (v < 0.01 ? 3 : 2) : 0), "Gas per day.", "No gas in this period.");
  $("table-gas").replaceChildren(table([["Day", (g) => g.label], ["Gas", (g) => usd(g.value, 3), "num"]], gas, "No gas in this period."));
  if (c.pnl.real.length) stepChart($("chart-real"), c.pnl.real, [c.pnl.real[0][0] - 60, 0], "Real profit");
}

// ───────────────────────────── the bot's own review (council) ─────────────────────────────

const VERDICT = { ok: ["ok", "✓", "fine"], warn: ["", "!", "check"], problem: ["bad", "✕", "problem"] };
const VIABLE = {
  viable: "The bot found trades worth making.",
  viable_for_others: "Other bots are earning here; this bot isn't yet.",
  unclear: "Not enough evidence yet to say if this can work.",
  not_viable: "Not worth it right now: the whole market has had almost nothing to win.",
};
const result = ([cls, icon, text], title) => el("span", { class: `result ${cls}`, title }, el("i", { "aria-hidden": "true", text: icon }), text);

function renderCouncil(c) {
  const box = $("c-findings"), r = c.enabled ? c.latest : null;
  if (!r) {
    $("c-verdict").textContent = c.enabled ? `First review after ${duration(c.review_every_s)} of scanning.` : "Turned off (council.enabled in the config).";
    for (const id of ["c-findings", "c-tuning", "c-history"]) $(id).replaceChildren();
    return;
  }
  $("c-verdict").replaceChildren(el("b", { text: VIABLE[r.viable] || "" }), ` Last review: ${when(r.created_at)}.`);
  const open = new Set([...box.querySelectorAll("details[open]")].map((d) => d.dataset.member)); // keep what is open
  box.replaceChildren(...r.findings.map((f) => el("details", { "data-member": f.member, open: open.has(f.member) ? "" : null },
    el("summary", {}, result(VERDICT[f.verdict] || VERDICT.warn), el("span", { text: f.title })), el("p", { class: "sub", text: f.detail || "No details." }))));

  const t = r.tuning, changes = [];
  if (t.min_trade_usd && !state.trade?.min_trade_usd.custom) changes.push(`smallest trade ${usd(t.min_trade_usd, 0)}`);
  if (t.min_pool_liquidity_usd !== null && t.min_pool_liquidity_usd !== undefined) changes.push(`smallest pool ${usd(t.min_pool_liquidity_usd, 0)}`);
  if (r.interval_s) changes.push(`a scan every ${r.interval_s} s`);
  const aside = Object.keys(t.quarantine || {}).length;
  if (aside) changes.push(`${aside} route(s) set aside`);
  const trials = Object.keys(t.trials || {});
  $("c-tuning").textContent = `It now uses: ${changes.join(", ") || "the default settings"}.` + (trials.length ? ` Trying out: ${trials.join(", ").replaceAll("_", " ")}.` : "");
  const actions = c.history.flatMap((h) => h.actions.map((a) => [h.created_at, a]));
  $("c-history").replaceChildren(actions.length
    ? el("details", {}, el("summary", { text: `Its last ${actions.length} change${actions.length === 1 ? "" : "s"}` }), el("ul", {}, actions.map(([at, a]) => el("li", {}, el("span", { class: "sub", text: `${when(at)}  ` }), a))))
    : "");
}

// ───────────────────────────── log ─────────────────────────────

const RESULT = {
  sim_ok: ["ok", "✓", "test-run OK"],
  sim_failed: ["bad", "✕", "test-run failed"],
  profitable: ["ok", "✓", "looks profitable"],
  below_min_profit: ["", "–", "under your minimum"],
  unprofitable_after_costs: ["", "–", "costs too high"],
  no_gross_profit: ["", "–", "gap too small"],
};
const LENDERS = { aave_v3: "loan: Aave 0.05%", balancer_v2: "loan: Balancer, free", uniswap_v4: "loan: Uniswap V4, free" };

/** "Pancake 0.05% → UniV4 0.05%": a route's pools in trade order (2 or 3), each linking to its pool. */
function route(o) {
  const pools = [o.leg1_pool, o.leg2_pool, o.leg3_pool];
  const names = (o.dexes || "").split(" → ").map((name, i) => [i ? " → " : "", pools[i] ? link(poolUrl(pools[i]), name) : name]);
  return o.flash_provider ? [names, ` · ${LENDERS[o.flash_provider] || LENDERS.aave_v3}`] : names;
}
const simResult = (r) => {
  if (!r.success) return result(r.simulated_profit ? ["", "–", "rejected"] : ["bad", "✕", "failed"], r.revert_reason || r.opp_reason);
  // Several routes can use the same mispriced pool: only the best one is counted.
  return r.counted ? result(["ok", "✓", "counted"]) : result(["ok", "✓", "OK, same gap"], "A better trade on the same gap was counted instead");
};
const TIME = (key) => (o) => two(when(o[key]), o.block ? blockLink(o.block) : "");
const ROUTE = ["Pair and route", (o) => two(o.pair || "", route(o))];
const LOG = {
  feed: { empty: "Nothing yet. Every gap the bot checks appears here.", columns: [
    ["Time", (o) => two(clock(o.found_at), blockLink(o.block)), "t"], ROUTE,
    ["Borrowed", (o) => (o.amount_in_usd ? usd(o.amount_in_usd, 0) : "–"), "num"],
    // "gap too small" rows were never costed: show "–", not a fake $0.00.
    ["Before costs", (o) => amount(o.gross_profit_usd), "num"],
    ["After costs", (o) => (o.status === "no_gross_profit" ? "–" : amount(o.net_profit_usd)), "num"],
    ["Result", (o) => result(RESULT[o.status] || ["", "–", o.status], o.revert_reason || o.reason)]] },
  missed: { ranged: true, empty: "None in this period.", columns: [
    ["Time", TIME("found_at"), "t"], ROUTE,
    ["Borrowed", (o) => usd(o.amount_in_usd, 0), "num"],
    ["Before costs", (o) => amount(o.gross_profit_usd), "num"],
    ["After costs", (o) => amount(o.net_profit_usd), "num"],
    ["Why not", (o) => o.reason || (RESULT[o.status] || [])[2] || o.status]] },
  simulations: { ranged: true, empty: "None in this period.", columns: [
    ["Time", TIME("created_at"), "t"], ROUTE,
    ["Borrowed", (r) => usd(r.amount_in_usd, 0), "num"],
    ["After costs", (r) => amount(r.net_profit_usd), "num"],
    ["Gas used", (r) => (r.gas_used ? count(r.gas_used) : "–"), "num"],
    ["Result", simResult]] },
  trades: { ranged: true, empty: "No real trades. The bot only simulates.", columns: [
    ["Time", TIME("created_at"), "t"], ROUTE,
    ["Transaction", (r) => (r.tx_hash ? link(`${CHAIN.explorer}/tx/${r.tx_hash}`, short(r.tx_hash)) : "–")],
    ["Gas", (r) => usd(r.gas_cost_usd, 3), "num"],
    ["After costs", (r) => amount(r.net_profit_usd), "num"],
    ["Result", (r) => result(r.status === "success" ? ["ok", "✓", "success"] : r.status === "pending" ? ["", "–", "pending"] : ["bad", "✕", r.status], r.error)]] },
  events: { empty: "Nothing yet.", columns: [["Time", (e) => when(e.ts), "t"], ["What happened", (e) => e.message]] },
};

function renderLog() {
  const { columns, ranged, empty: none } = LOG[state.tab], rows = state.rows[state.tab], shown = state.showAll ? rows : rows.slice(0, ROWS_SHOWN);
  $("log-range").hidden = !ranged;
  $("log").replaceChildren(table(columns, shown, none));
  $("log-more").hidden = rows.length <= ROWS_SHOWN;
  $("log-more").textContent = state.showAll ? "Show fewer" : `Show all ${rows.length}`;
}
/** New rows must not push away the row someone is reading or clicking. */
const updateLog = () => { if (!$("log").matches(":hover, :focus-within")) renderLog(); };

// ───────────────────────────── data flow ─────────────────────────────

async function refreshAll() {
  const request = ++state.request;
  const [stats, charts, simulations, trades, paper, council] = await Promise.all([
    api(`/api/stats?range=${state.range}`),
    api(`/api/charts?range=${state.range}`),
    api(`/api/records?kind=simulations&range=${state.range}&limit=200`),
    api(`/api/records?kind=trades&range=${state.range}&limit=200`),
    api("/api/paper"),
    api("/api/council"),
  ]);
  if (request !== state.request) return; // a newer request (another range) is on its way
  Object.assign(state.rows, { simulations, trades });
  renderPaper(paper);
  renderCouncil(council);
  renderStats(stats);
  renderCharts(charts);
  updateLog();
}
const refreshQuietly = () => refreshAll().catch((e) => console.warn("refresh failed, trying again soon:", e.message));

function connectStream(afterId) {
  const es = new EventSource(`/api/stream?after_id=${afterId}`);
  es.addEventListener("status", (e) => renderStatus(JSON.parse(e.data)));
  es.addEventListener("opportunity", (e) => {
    const o = JSON.parse(e.data), feed = state.rows.feed;
    if (feed.some((x) => x.id === o.id)) return;
    feed.unshift(o);
    feed.length = Math.min(feed.length, MAX_FEED);
    // Keep the rest in step with the feed (debounced: a scan can deliver several gaps at once).
    clearTimeout(state.timer);
    state.timer = setTimeout(refreshQuietly, 800);
  });
  es.addEventListener("event", (e) => { state.rows.events.unshift(JSON.parse(e.data)); updateLog(); });
  let lost = false;
  es.onerror = () => { lost = true; $("notice").textContent = "Connection to the dashboard lost. Reconnecting…"; $("notice").hidden = false; };
  // Events logged while we were disconnected are not replayed by the stream: reload them.
  es.onopen = () => { if (lost) { lost = false; api("/api/events").then((rows) => { state.rows.events = rows; updateLog(); }).catch(() => {}); } };
}

const runMessage = (text, error = false) => { $("run-msg").textContent = text; $("run-msg").classList.toggle("error", error); };

/** "Try your own amount": a new virtual wallet, and optionally one exact size for every trade. */
/** A date field's value (local day) for a unix time, and back to the start of that day. */
const pad2 = (n) => String(n).padStart(2, "0");
const dateValue = (t) => { const d = new Date(t * 1000); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const dayStart = (value) => { const [y, m, d] = value.split("-").map(Number); return new Date(y, m - 1, d).getTime() / 1000; };

/** The recorded wallet, counted again from `money` and only from `from` on (the demo's own replay). */
function replay(p, money, from) {
  let before = p.start_usd, value = money;
  const history = [];
  for (const [t, v] of p.history) {
    const profit = v - before;
    before = v;
    if (t >= from) history.push([t, (value += profit)]);
  }
  const profit = value - money;
  return { ...p, start_usd: money, started_at: from, trades: history.length, profit_usd: profit, value_usd: value,
    return_pct: (profit / money) * 100, history, recent: p.recent.filter((r) => r.t >= from) };
}

/** "Try your own amount": a new virtual wallet from now or a past day, and optionally one exact size for every trade. */
async function startRun(e) {
  e.preventDefault();
  runMessage("");
  const start = $("run-start"), size = $("run-trade"), fromInput = $("run-from");
  for (const input of [start, size, fromInput]) {
    const bad = !input.validity.valid || (input === start && !Number.isFinite(input.valueAsNumber));
    input.setAttribute("aria-invalid", bad);
    if (bad) {
      input.focus();
      return runMessage(input === fromInput ? "From: that date is not complete. Pick a day, or leave it empty for now." 
        : `${input.labels[0].textContent}: enter an amount from $1 to $10,000,000.`, true);
    }
  }
  const money = start.valueAsNumber, each = Number.isFinite(size.valueAsNumber) ? size.valueAsNumber : null;
  const from = fromInput.value ? Math.max(0, dayStart(fromInput.value)) : null; // null = from now; any day, past or future
  const first = state.paper.data_from;
  // Said plainly: the recording has a first day, so an earlier day adds nothing before it.
  const before = from !== null && first && from < first ? ` The bot's recording starts on ${day(first)}, so the first trades come from then.` : "";
  const later = from !== null && from > now() ? ` Counting starts on ${day(from)}.` : "";
  if (DEMO) { // the same recorded trades, counted from another amount and day
    const p = replay(state.paper, money, from ?? state.paper.started_at);
    renderPaper(p);
    if (later) return runMessage(`The recording ends on ${day(now())}, so it has no trades after ${day(from)}.`);
    return runMessage(`${count(p.trades)} recorded trade${p.trades === 1 ? "" : "s"} since ${day(p.started_at)}, from ${usd(money)}.${before} Run the bot yourself to pick the trade size.`);
  }
  const sizeText = each ? `${usd(each, 0)} per trade` : "the best size for each trade";
  const fromText = from !== null ? `from ${day(from)}` : "from now";
  const note = from !== null && from < now() && each ? " Trades already found keep the size they were found at." : "";
  if (!confirm(`Start a new run with ${usd(money)} and ${sizeText}, counted ${fromText}? Earlier trades stay in the log.${note}`)) return;
  try {
    await control({ action: "new_run", paper_wallet_usd: money, trade_usd: each, started_at: from });
  } catch (err) {
    return runMessage(`Not started: ${err.message}`, true);
  }
  fromInput.value = "";
  await refreshAll();
  runMessage(from !== null ? `Started ${fromText}: ${usd(money)}, ${sizeText}.${note}${before}${later}`
    : `Started: ${usd(money)}, ${sizeText}. The first results come when the bot finds a gap.`);
}

function setUpControls() {
  const failed = (e) => alert(`That did not work: ${e.message}`);
  $("btn-start").onclick = () => control({ action: "start" }).catch(failed);
  $("btn-pause").onclick = () => control({ action: "pause" }).catch(failed);
  $("btn-reset").onclick = () => control({ action: "reset_kill" }).catch(failed);
  $("btn-kill").onclick = () => {
    if (confirm("Use the kill switch? The bot stops at once and stays stopped until you reset it.")) control({ action: "kill" }).catch(failed);
  };
  $("run-form").onsubmit = startRun;
  $("run-form").oninput = () => runMessage("");
  $("btn-council-reset").onclick = () => {
    if (confirm("Undo every setting the bot's review changed?")) control({ action: "reset_council" }).then(refreshAll).catch(failed);
  };
  $("trade-form").onsubmit = saveTradeSettings;
  $("trade-form").oninput = (e) => { e.target.setAttribute("data-edited", ""); tradeMessage(""); };
  $("btn-trade-reset").onclick = () => sendTradeSettings({ action: "reset_trading" }, "Back to the default values.");

  // The time range is offered twice (results and log); both always show the same choice.
  const ranges = [...document.querySelectorAll(".range")];
  const pickRange = (range) => {
    state.range = range;
    ranges.forEach((box) => box.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.range === range)));
  };
  ranges.forEach((box) => box.append(...RANGES.map(([range, text]) =>
    el("button", { type: "button", "data-range": range, text, onclick: () => { pickRange(range); refreshAll().then(renderLog).catch(failed); } }))));
  pickRange(state.range);

  const tabs = [...document.querySelectorAll("[role=tab]")];
  const pickTab = (tab) => {
    tabs.forEach((x) => { x.setAttribute("aria-selected", x === tab); x.tabIndex = x === tab ? 0 : -1; });
    state.tab = tab.dataset.tab;
    state.showAll = false;
    renderLog();
  };
  tabs.forEach((tab, i) => {
    tab.onclick = () => pickTab(tab);
    tab.onkeydown = (e) => {
      const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!d) return;
      const next = tabs[(i + d + tabs.length) % tabs.length];
      pickTab(next);
      next.focus();
    };
  });
  pickTab(tabs[0]);
  $("log-more").onclick = () => { state.showAll = !state.showAll; renderLog(); };

  // Charts are drawn for the current width: redraw when it changes, or when a closed part opens.
  const redraw = () => { renderEdges(state.edges || {}); refreshQuietly(); };
  let timer, width = innerWidth;
  addEventListener("resize", () => {
    if (innerWidth === width) return;
    width = innerWidth;
    clearTimeout(timer);
    timer = setTimeout(redraw, 200);
  });
  document.querySelector(".more").addEventListener("toggle", (e) => { if (e.target.open) refreshQuietly(); });
}

async function init() {
  setUpControls();
  renderStatus(await api("/api/status"));
  if (DEMO) {
    $("run-trade").disabled = true;
    $("run-trade").placeholder = "fixed here";
    $("run-go").textContent = "Show it";
    $("run-from-note").textContent = "Pick From: the day you would have put the money in.";
  }
  const [feed, events] = await Promise.all([api("/api/opportunities?limit=100"), api("/api/events")]);
  Object.assign(state.rows, { feed, events });
  await refreshAll();
  renderLog();
  if (DEMO) return; // a recording: nothing new will come
  connectStream(feed.length ? Math.max(...feed.map((o) => o.id)) : 0);
  setInterval(refreshQuietly, 15_000);
}

init().catch((e) => { $("notice").textContent = `The dashboard could not load: ${e.message}`; $("notice").hidden = false; console.error(e); });
