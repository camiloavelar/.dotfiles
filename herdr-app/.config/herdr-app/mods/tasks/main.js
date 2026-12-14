// Superpowers plan progress for the focused folder's repo.
// Tasks come from the plan (docs/superpowers/plans/*.md, "### Task N: name", "- [ ]" steps);
// done marks come from the SDD ledger (.superpowers/sdd/<plan>/progress.md, "Task N: complete ...",
// or the older "- [x] Task N: ..." checklist). The plan is the one the followed Claude session
// touched (found in its log); without one, the repo's latest plan shows as a card. Polls every 3s.
// The panel has three tabs. Activity: the followed Claude agent's turn as a timeline, from its session log
// (terminal -> `hc get` pid -> ~/.claude/sessions/<pid>.json -> ~/.claude/projects/<slug>/<id>.jsonl),
// and what the turn took once it stops. Plan: the plan above. Agents: every agent,
// who needs you first; a click pins the panel to one.
// props {panel: true}: side panel card. props {compact: true}: tab bar chip that opens the panel.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, agents, exec, home, readTextFile, watchFolder, theme, props, layout, run, shared, setShared, settings } from "herdr";

const POLL_MS = 3000;
const ICON = (n) => `mods/tasks/${n}.svg`;
const WC = (n) => `mods/workspace-chrome/${n}.svg`;
const SPINNER = WC("spinner");
// Claude Code's spinner: its glyphs and its orange (lit: the highlight that runs along the verb).
const GLYPHS = ["\u00b7", "\u2722", "\u2733", "\u2736", "\u273b", "\u273d", "\u273b", "\u2736", "\u2733", "\u2722"];
const CLAUDE = "#d97757", CLAUDE_LIT = "#f7c4ac";
const toolIcon = (name) => (name === "Bash" ? WC("terminal") : name === "Read" ? WC("file-text")
  : /Edit|Write/.test(name) ? WC("square-pen") : /Grep|Glob|Search|Fetch/.test(name) ? WC("search")
  : name === "Agent" || name === "Task" ? WC("layers") : name.includes("__") ? WC("server") : WC("square"));

// "48s", "1m 52s", "1h 5m". `coarse` drops the seconds past a minute, for times that keep counting.
const fmtDur = (ms, coarse = false) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return coarse || !(s % 60) ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};
const clock = (ts) => (ts ? new Date(ts).toTimeString().slice(0, 5) : "");
const statusText = (a) => `${a.status === "blocked" ? "needs you" : a.status ?? ""}${a.since ? ` \u00b7 ${fmtDur(Date.now() - a.since, true)}` : ""}`;
const paneOf = (a) => panes().find((p) => p.pane === a.pane) ?? null;
const branchOf = (a) => paneOf(a)?.branch ?? spaces().find((s) => s.id === a.space)?.branch ?? null;

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  if (space?.machine) return null; // files on another machine: not supported
  return pane?.cwd || f?.cwd || space?.folder || null;
}

function find(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const c of node.children ?? []) { const r = find(c, id); if (r) return r; }
  return null;
}

const dirname = (p) => p.slice(0, p.lastIndexOf("/"));
const basename = (p) => p.slice(p.lastIndexOf("/") + 1);
const TASK_HEAD = /^#{2,4}\s+Task\s+(\d+)\s*[:.\u2013\u2014-]?\s*(.*)$/i;

function parsePlan(text) {
  const tasks = [];
  let title = null, cur = null, fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; if (cur) cur.body.push(line); continue; }
    if (fenced) { if (cur) cur.body.push(line); continue; }
    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1 && !title) title = h1[1].trim();
    const m = TASK_HEAD.exec(line);
    if (m) { cur = { n: +m[1], name: m[2].trim() || `Task ${m[1]}`, steps: 0, checked: 0, items: [], body: [] }; tasks.push(cur); continue; }
    if (/^#{1,2}\s/.test(line)) cur = null; // a new top section ends the task
    if (cur) cur.body.push(line);
    const s = /^\s*[-*]\s+\[([ xX])\]\s*(.*)$/.exec(line);
    if (s && cur) { cur.steps++; if (s[1] !== " ") cur.checked++; cur.items.push({ text: s[2], checked: s[1] !== " " }); }
  }
  for (const t of tasks) t.body = t.body.join("\n").trim();
  return { title, tasks };
}

// "4", "4+5", "3 e 4", "3 and 4", "1-3", "1, 2" -> [numbers]
function taskIds(spec) {
  const out = [];
  for (const part of spec.split(/\s*(?:\+|,|&|\be\b|\band\b)\s*/i)) {
    const r = /^(\d+)\s*-\s*(\d+)$/.exec(part.trim());
    if (r) for (let i = +r[1]; i <= +r[2] && i - +r[1] < 50; i++) out.push(i);
    else if (/^\d+$/.test(part.trim())) out.push(+part.trim());
  }
  return out;
}

function parseLedger(text) {
  const done = new Set(), started = new Set(), legacy = [], lines = {};
  let plan = null;
  for (const line of text.split("\n")) {
    const p = /plan:\s*(\S.*)$/i.exec(line);
    if (p && !plan) plan = p[1].trim();
    let m = /^\s*Tasks?\s+(\d+(?:\s*(?:\+|,|&|-|\be\b|\band\b)\s*\d+)*)\s*:\s*(.*)$/i.exec(line);
    if (m) {
      const ids = taskIds(m[1]), isDone = /^complete\b/i.test(m[2]);
      for (const n of ids) {
        started.add(n);
        if (isDone) { done.add(n); lines[n] = line.trim(); }
      }
    }
    m = /^\s*[-*]\s+\[([ xX])\]\s*Task\s+(\d+)\s*[:.\u2013\u2014-]?\s*(.*)$/i.exec(line);
    if (m) {
      const ok = m[1] !== " ";
      legacy.push({ n: +m[2], name: m[3].replace(/\s+[\u2013\u2014-]\s+commit\b.*$/i, "").trim(), steps: 0, checked: 0 });
      if (ok) done.add(+m[2]);
      lines[+m[2]] = line.trim();
    }
  }
  return { done, started, legacy, plan, lines };
}

// Each task's state: done (ledger "complete", or every step ticked), working, or pending.
// Working: a task the ledger mentions but hasn't completed; else `active`, the task the session
// last dispatched an agent for ("Implement Task 2", "Review Task 2"), until the ledger completes
// it (SDD writes a task's first ledger line only after it is implemented); else, for inline runs
// ticking the plan, the first open task with a checked step.
function assignStates(tasks, done, started, active) {
  const anyStarted = tasks.some((x) => started.has(x.n) && !done.has(x.n));
  const activeOpen = active != null && !done.has(active) && tasks.some((x) => x.n === active);
  let current = false;
  for (const task of tasks) {
    const finished = done.has(task.n) || (task.steps > 0 && task.checked === task.steps);
    if (finished) task.state = "done";
    else if (anyStarted ? started.has(task.n) : activeOpen ? task.n === active : !current && !started.size && task.checked > 0) { task.state = "working"; current = true; }
    else task.state = "pending";
  }
}

// A plan or SDD workspace under root, as { title, file, tasks: [{n, name, steps, checked, state}] }:
// `want` ({plan} or {dir}) when given, else the newest one. `active`: see assignStates.
async function load(root, want = null, active = null) {
  const sdd = `${root}/.superpowers/sdd`, plans = `${root}/docs/superpowers/plans`;
  // The session's workspace can live outside root (a worktree's ledger for a plan in the main checkout).
  const away = want?.dir && !want.dir.startsWith(sdd) ? [want.dir] : [];
  const r = await exec("find", [sdd, plans, ...away, "-maxdepth", "2", "(", "-name", "*.md", "-o", "-name", "plan-path", ")",
    "-exec", "stat", "-f", "%m %N", "{}", "+"], { timeout: 5000 }).catch(() => null);
  const files = (r?.stdout ?? "").split("\n").filter(Boolean).map((l) => {
    const i = l.indexOf(" ");
    return { t: +l.slice(0, i), path: l.slice(i + 1) };
  });

  // SDD workspaces: each folder under sdd (or sdd itself, the old layout) with a ledger or marker.
  const spaces = new Map();
  for (const f of files.filter((f) => f.path.startsWith(`${sdd}/`) || away.includes(dirname(f.path)))) {
    const dir = dirname(f.path);
    const w = spaces.get(dir) ?? { dir, t: 0, ledger: null, marker: null };
    w.t = Math.max(w.t, f.t);
    if (basename(f.path) === "progress.md") w.ledger = f.path;
    if (basename(f.path) === "plan-path") w.marker = f.path;
    spaces.set(dir, w);
  }
  const resolve = (p) => (p.startsWith("/") ? p : `${root}/${p}`);
  const candidates = [];
  for (const w of spaces.values()) {
    if (!w.ledger && !w.marker) continue;
    const ledgerText = w.ledger ? (await readTextFile(w.ledger)) ?? "" : "";
    const ledger = parseLedger(ledgerText);
    const marker = w.marker ? ((await readTextFile(w.marker)) ?? "").trim() : "";
    const planRef = marker || ledger.plan;
    candidates.push({ t: w.t, plan: planRef ? resolve(planRef) : null, ledger, dir: w.dir });
  }
  const claimed = new Set(candidates.map((c) => c.plan));
  for (const f of files.filter((f) => f.path.startsWith(`${plans}/`) && f.path.endsWith(".md"))) {
    if (!claimed.has(f.path)) candidates.push({ t: f.t, plan: f.path, ledger: null });
  }
  let pick;
  if (want) {
    pick = candidates.find((c) => (want.dir && c.dir === want.dir) || (want.plan && c.plan === want.plan && c.ledger))
      ?? candidates.find((c) => want.plan && c.plan === want.plan)
      ?? (want.plan ? { t: 0, plan: want.plan, ledger: null } : null);
    if (!pick) return null;
  } else {
    if (!candidates.length) return null;
    pick = candidates.sort((a, b) => b.t - a.t)[0];
  }

  const planText = pick.plan ? await readTextFile(pick.plan).catch(() => null) : null;
  if (want?.plan && !planText && !pick.ledger) return null; // a plan the session named that's gone
  const plan = planText ? parsePlan(planText) : { title: null, tasks: [] };
  const done = pick.ledger?.done ?? new Set();
  const tasks = plan.tasks.length ? plan.tasks : pick.ledger?.legacy ?? [];
  const started = pick.ledger?.started ?? new Set();
  const paths = new Set(files.map((f) => f.path));
  for (const task of tasks) {
    task.ledgerLine = pick.ledger?.lines?.[task.n] ?? null;
    const report = pick.dir ? `${pick.dir}/task-${task.n}-report.md` : null;
    task.report = report && paths.has(report) ? report : null;
  }
  assignStates(tasks, done, started, active);
  const title = (plan.title || (pick.plan ? basename(pick.plan).replace(/\.md$/, "") : "Plan"))
    .replace(/\s+Implementation Plan$/i, "");
  return { title, file: pick.plan, started: Boolean(pick.ledger), tasks };
}

const plain = (l) => l.replace(/\*\*|__|`/g, "").replace(/^#+\s+/, "").replace(/^[-*]\s+/, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
const oneLine = (text, max = 160) => {
  const l = plain(String(text ?? "").split("\n").map((x) => x.trim()).find(Boolean) ?? "");
  return l.length > max ? `${l.slice(0, max - 1)}\u2026` : l;
};

// A tool call as Claude Code shows it: the Bash description, else tool + target.
function describe(x) {
  const i = x.input ?? {}, file = (p) => (p ? basename(String(p)) : "");
  switch (x.name) {
    case "Bash": return i.description || `$ ${oneLine(i.command)}`;
    case "Read": return `Read ${file(i.file_path)}`;
    case "Edit": case "MultiEdit": return `Edit ${file(i.file_path)}`;
    case "Write": return `Write ${file(i.file_path)}`;
    case "NotebookEdit": return `Edit ${file(i.notebook_path)}`;
    case "Grep": return `Search "${oneLine(i.pattern, 60)}"`;
    case "Glob": return `Find ${i.pattern}`;
    case "Agent": case "Task": return `Agent: ${i.description ?? i.subagent_type ?? ""}`;
    case "Skill": return `Skill ${i.skill}`;
    case "WebFetch": return `Fetch ${i.url}`;
    case "WebSearch": return `Web search "${oneLine(i.query, 60)}"`;
    case "AskUserQuestion": return "Asking you a question";
    case "ToolSearch": return "Loading tools";
    default: return x.name.includes("__") ? x.name.split("__").pop().replace(/_/g, " ") : x.name;
  }
}

// The plan task an Agent/Task dispatch is for ("Implement Task 2: the rule"), or null.
function taskOf(x) {
  if (x.name !== "Agent" && x.name !== "Task") return null;
  const m = /\bTask\s+(\d+)\b/i.exec(String(x.input?.description ?? ""));
  return m ? +m[1] : null;
}

// Which SDD stage a task dispatch is: "Review Task 2 (spec)" -> spec, another review -> quality.
function phaseOf(x) {
  const d = String(x.input?.description ?? "");
  return !/review/i.test(d) ? "implement" : /spec/i.test(d) ? "spec" : "quality";
}

const MAX_DETAIL = 4000;
const clip = (text, max = MAX_DETAIL) => {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max)}\n\u2026 (${s.length - max} more chars)` : s;
};
// A fenced block that survives backticks inside the text.
const fence = (text, lang = "") => `\`\`\`\`${lang}\n${clip(text).replace(/\`\`\`\`/g, "\`\`\` \`")}\n\`\`\`\``;

// What a step did, in full: the command, the edit, the prompt.
function inputDetail(x) {
  const i = x.input ?? {};
  switch (x.name) {
    case "Bash": return fence(i.command, "sh");
    case "Read": return `\`${i.file_path}\`${i.offset ? ` from line ${i.offset}` : ""}`;
    case "Edit": return `\`${i.file_path}\`\n\n${fence([...String(i.old_string ?? "").split("\n").map((l) => `- ${l}`), ...String(i.new_string ?? "").split("\n").map((l) => `+ ${l}`)].join("\n"), "diff")}`;
    case "Write": return `\`${i.file_path}\`\n\n${fence(i.content)}`;
    case "Grep": return `\`${i.pattern}\`${i.path ? ` in \`${i.path}\`` : ""}`;
    case "Glob": return `\`${i.pattern}\`${i.path ? ` in \`${i.path}\`` : ""}`;
    case "Agent": case "Task": return clip(i.prompt ?? "");
    default: return fence(JSON.stringify(i, null, 2), "json");
  }
}
const resultText = (r) => (typeof r.content === "string" ? r.content
  : Array.isArray(r.content) ? r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") : "");

const KEEP = 200;              // steps kept per turn
const TURNS = 10;              // earlier turns kept per session
const TAIL_BYTES = 2 * 1024 * 1024; // how far back the first read of a log starts

// UTF-8 length of a string, to advance a byte offset by what was read.
function utf8Len(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

const userText = (d) => {
  if (d.isMeta || d.isCompactSummary) return null;
  const c = d.message?.content;
  const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n") : "";
  return t && !t.startsWith("<") ? t : null;
};

// One log record into a session's steps and prompt (sub-agents left out).
function consume(st, d) {
  if (d.type === "queue-operation" && d.operation === "enqueue" && d.content) { st.prompt = oneLine(d.content); return; }
  if (d.isSidechain || !d.message) return;
  const c = d.message.content, at = Date.parse(d.timestamp) || null, before = st.lastAt;
  if (at) st.lastAt = at;
  if (d.type === "user") {
    const t = userText(d);
    // A prompt starts a turn: the timeline and its counts are the turn's.
    if (t) {
      // The turn that ends here stays in the list, above the new one.
      if (st.steps.length && (st.turn.seen || st.turn.steps)) {
        for (const s of st.steps) s.running = false;
        st.turns.push({ key: `turn-${at}-${st.turns.length}`, prompt: st.turn.prompt, at: st.turn.at, endAt: before,
          steps: st.steps, count: st.turn.steps, errors: st.turn.errors, seen: st.turn.seen });
        if (st.turns.length > TURNS) st.turns.shift();
      }
      st.prompt = oneLine(t, 400); st.steps = []; st.open = new Map();
      st.turn = { at, steps: 0, errors: 0, seen: true, prompt: st.prompt };
    }
    if (Array.isArray(c)) for (const x of c) {
      if (x.type !== "tool_result") continue;
      const s = st.open.get(x.tool_use_id);
      if (s) {
        s.running = false; s.error = Boolean(x.is_error); s.output = resultText(x); st.open.delete(x.tool_use_id);
        if (at && s.at) s.ms = at - s.at;
        if (s.error) st.turn.errors++;
      }
    }
    return;
  }
  if (d.type !== "assistant" || !Array.isArray(c)) return;
  for (const x of c) {
    if (x.type === "text" && x.text?.trim()) st.steps.push({ kind: "text", key: `${d.uuid}-${st.steps.length}`, text: oneLine(x.text, 280), full: x.text, at });
    if (x.type === "tool_use") {
      const n = taskOf(x);
      if (n != null) { st.lastTask = n; st.lastPhase = phaseOf(x); }
      const s = { kind: "tool", key: x.id, tool: x.name, text: describe(x), detail: inputDetail(x), running: true, error: false, output: null, at, ms: null };
      st.steps.push(s); st.open.set(x.id, s); st.turn.steps++;
    }
  }
  if (st.steps.length > KEEP) {
    for (const s of st.steps.splice(0, st.steps.length - KEEP)) if (s.kind === "tool") st.open.delete(s.key);
  }
}

// Plan and SDD workspace paths in text: absolute, ~/, or relative to the repo.
const PLAN_RE = /((?:~|\/)[^\s"'`\\]*?)?(docs\/superpowers\/plans\/[\w.@+-]+\.md|\.superpowers\/sdd(?:\/[\w.@+-]+)?)/g;
const repoOf = (p) => {
  const i = p.indexOf("/docs/superpowers/plans/"), j = p.indexOf("/.superpowers/sdd");
  return i >= 0 ? p.slice(0, i) : j >= 0 ? p.slice(0, j) : null;
};

// Plan and workspace paths one log record names, into `found` (path -> {score, seq}), scored by
// how strongly the session owns them: 3 it wrote the ledger or ran the plan (task-done,
// sdd-workspace, an implementer's workspace), 2 it wrote the plan or handed it to an agent or
// skill, 1 it read or mentioned it. Returns whether anything was added.
function mention(found, d, base, seq) {
  let added = false;
  const add = (text, score) => {
    for (const m of String(text ?? "").matchAll(PLAN_RE)) {
      let pre = m[1] ?? "", rest = m[2];
      if (pre.startsWith("~")) pre = home() + pre.slice(1);
      let path = pre ? `${pre.replace(/\/$/, "")}/${rest}` : `${base}/${rest}`;
      if (!path.startsWith("/")) continue;
      // An old-layout file right under sdd/ (progress.md, task-1-brief.md) is that workspace.
      const sdd = /^(.*\/\.superpowers\/sdd)(\/[^/]+)?$/.exec(path);
      if (sdd && (!sdd[2] || /\.(md|diff)$|^\/(plan-path|\.gitignore)$/.test(sdd[2]))) path = sdd[1];
      const prev = found.get(path);
      // seq: the last time the session owned it (wrote, ran, handed off); a later read doesn't count.
      found.set(path, { score: Math.max(prev?.score ?? 0, score), seq: score >= 2 || !prev ? seq : prev.seq });
      added = true;
    }
  };
  const c = d.message?.content;
  if (d.type === "user") { add(userText(d), 1); return added; }
  if (d.type !== "assistant" || !Array.isArray(c)) return added;
  for (const x of c) {
    if (x.type !== "tool_use") continue;
    const i = x.input ?? {};
    if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(x.name)) {
      const f = String(i.file_path ?? i.notebook_path ?? "");
      add(f, f.includes("/.superpowers/sdd") ? 3 : 2);
    } else if (x.name === "Bash") {
      const cmd = String(i.command ?? "");
      add(cmd, 1);
      // Running superpowers' scripts on a plan, or appending to a ledger.
      for (const m of cmd.matchAll(/(?:^|[\s;&|(\/])(?:sdd-workspace|task-done|task-start|task-brief|review-package)\s+["']?([^\s"';&|)]+)/g)) add(m[1], 3);
      for (const m of cmd.matchAll(/(?:>>|\btee\s+-a)\s*["']?([^\s"';&|)]*\.superpowers\/sdd\/[^\s"';&|)]*)/g)) add(m[1], 3);
    } else if (x.name === "Agent" || x.name === "Task" || x.name === "Skill") {
      const text = JSON.stringify(i);
      add(text, 2);
      if (/\.superpowers\/sdd/.test(text)) add(text.match(/[^\s"']*\.superpowers\/sdd\/[\w.@+-]+/g)?.join(" "), 3);
    } else add(JSON.stringify(i), 1);
  }
  return added;
}

async function sessionLog(address) {
  const g = await exec("hc", ["get", address, "--json"], { timeout: 5000 }).catch(() => null);
  if (g?.code !== 0) return null;
  const pid = JSON.parse(g.stdout)?.foreground?.pid;
  if (!pid) return null;
  const s = await readTextFile(`${home()}/.claude/sessions/${pid}.json`).catch(() => null);
  if (!s) return null;
  const { sessionId, cwd } = JSON.parse(s);
  if (!sessionId) return null;
  const guess = `${home()}/.claude/projects/${String(cwd ?? "").replace(/[^A-Za-z0-9]/g, "-")}/${sessionId}.jsonl`;
  return { pid, sessionId, cwd, guess };
}

export default class Tasks extends View {
  init(_props, cx) {
    this.root = null; this.data = null; this.repoPlan = null; this.note = "Loading…";
    this.agent = null; this.act = null; this.session = null;
    this.busy = false; this.again = false; this.sig = null; this.watched = null;
    this.roots = new Map();     // cwd -> repo root ("" when not a repo)
    this.logs = new Map();      // terminal address -> { at, s } (hc get + sessions file, 10s)
    this.sessions = new Map();  // sessionId -> incremental log state
    this.expanded = new Set(); this.reports = new Map(); // report path -> text
    this.showRepo = false;
    this.tab = "activity"; this.pin = null; this.all = null; this.phase = null;
    this.scroll = ScrollHandle.new(); // the Activity list: kept at its end while new steps come in
    // The tab bar remembers each space's open panel, but only panels listed here.
    const panels = shared("workspace.panels");
    if (props()?.panel && Array.isArray(panels) && !panels.includes("tasks")) setShared("workspace.panels", [...panels, "tasks"]);
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => this.refresh(cx));
  }

  // The agent to follow: the one pinned in the Agents tab, else the focused terminal if it's one,
  // else the first in the focused tab.
  followed() {
    return (this.pin && agents().find((a) => a.address === this.pin)) || this.natural();
  }

  // The agent the panel follows with nothing pinned.
  natural() {
    const f = focused(), list = agents();
    return list.find((a) => a.address === f?.terminal || a.address === f?.agent)
      || list.find((a) => a.tab === f?.tab) || null;
  }

  // Every agent for the Agents tab, who needs you first: its last step and, for a Claude agent
  // on a plan, each task's state.
  async overview() {
    const out = [];
    for (const a of agents()) {
      const row = { a, line: null, states: null };
      if (a.app === "claude-code") {
        try {
          const st = await this.sessionOf(a);
          row.line = st?.steps[st.steps.length - 1]?.text ?? st?.prompt ?? null;
          const want = st && (await this.sessionPlan(st));
          const d = want && (await load(repoOf(want.plan ?? want.dir), want, st.lastTask));
          if (d?.tasks?.length) row.states = d.tasks.map((x) => x.state);
        } catch {}
      }
      out.push(row);
    }
    const rank = { blocked: 0, working: 1, done: 2, idle: 3 };
    return out.sort((x, y) => (rank[x.a.status] ?? 4) - (rank[y.a.status] ?? 4));
  }

  // Coalesced: a refresh asked for while one runs runs once more after it.
  refresh(cx) {
    // A run that never finished (it threw, or its task was dropped) stops blocking after a minute.
    if (this.busy && Date.now() - this.busyAt < 60000) { this.again = true; return; }
    this.busy = true; this.busyAt = Date.now();
    cx.spawn(async (cx) => {
      const panel = Boolean(props()?.panel);
      // Everything is computed first and swapped in at once, so a redraw never sees half a state.
      const next = { agent: null, session: null, act: null, data: null, repoPlan: null, note: null, root: null, phase: null, all: this.all };
      try {
        await this.follow(next, panel);
        const st = next.session && this.sessions.get(next.session.sessionId);
        // The plan this session touched, wherever its repo is.
        const want = st ? await this.sessionPlan(st) : null;
        next.data = want ? await load(repoOf(want.plan ?? want.dir), want, st.lastTask) : null;
        next.phase = st?.lastPhase ?? null;
        if (panel && this.tab === "agents") next.all = await this.overview();
        // A pinned agent's folder, not the focused one's.
        const cwd = (next.agent?.address === this.pin && paneOf(next.agent)?.cwd) || location();
        next.root = cwd ? await this.repoRoot(cwd) : null;
        if (panel && !next.data) {
          // Fallback: the repo's newest plan, shown collapsed.
          if (!cwd) next.note = "No folder for this space";
          else if (!next.root) next.note = "Not in a git repository";
          else {
            next.repoPlan = await load(next.root);
            if (!next.repoPlan) next.note = "No superpowers plan in this repo";
          }
        }
      } catch (e) {
        next.note = `Couldn't read the plan: ${e}`;
      }
      Object.assign(this, next);
      if (next.session) this.watch(dirname(next.session.path), cx);
      const sig = this.signature();
      if (sig !== this.sig) { this.sig = sig; cx.notify(); }
      this.busy = false;
      // The chip copy, always on screen, keeps every agent's progress for the agents list.
      if (!panel) await this.progressAll().catch(() => {});
      if (this.again) { this.again = false; this.refresh(cx); }
    });
  }

  // What the panel shows, as text: redraw only when it changes.
  signature() {
    const plan = (d) => d && [d.file, d.title, d.started, d.tasks.map((x) => `${x.n}${x.state}${x.checked}`).join(",")];
    return JSON.stringify([
      this.agent && [this.agent.address, statusText(this.agent), this.agent.title, this.agent.app],
      this.act && [this.act.prompt, this.act.spinner, this.act.turn, this.act.turns.map((x) => x.key), this.act.steps.map((x) => [x.key, x.text, x.running, x.error, x.output?.length, x.ms,
        x.running && x.at ? fmtDur(Date.now() - x.at, true) : 0])],
      plan(this.data), plan(this.repoPlan), this.note, this.root, this.phase,
      this.all?.map((r) => [r.a.address, statusText(r.a), r.a.title, r.line, r.states?.join()]),
    ]);
  }

  // Redraw soon after the agent writes its log, not only on the timer.
  watch(dir, cx) {
    if (this.watched === dir) return;
    this.watched = dir;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === dir) {
          await watchFolder(dir);
          if (this.watched === dir) this.refresh(cx);
        }
      } catch { if (this.watched === dir) this.watched = null; }
    });
  }

  async repoRoot(cwd) {
    if (!this.roots.has(cwd)) {
      const g = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 5000 }).catch(() => null);
      this.roots.set(cwd, g?.code === 0 ? g.stdout.trim() : "");
    }
    return this.roots.get(cwd) || null;
  }

  // A Claude agent's session log state, read up to now (null when it can't be found).
  async sessionOf(a) {
    let hit = this.logs.get(a.address);
    if (!hit || Date.now() - hit.at > 10000) {
      hit = { at: Date.now(), s: await sessionLog(a.address).catch(() => null) };
      this.logs.set(a.address, hit);
    }
    const s = hit.s;
    if (!s) return null;
    let st = this.sessions.get(s.sessionId);
    // Entering a worktree moves the log to that cwd's project folder: start over from the new file.
    if (st && st.path !== s.guess && (await exec("test", ["-f", s.guess]).catch(() => null))?.code === 0) {
      this.sessions.delete(s.sessionId);
      st = null;
    }
    if (!st) {
      let path = s.guess;
      if ((await exec("test", ["-f", path]).catch(() => null))?.code !== 0) {
        const f = await exec("find", [`${home()}/.claude/projects`, "-maxdepth", "2", "-name", `${s.sessionId}.jsonl`], { timeout: 5000 }).catch(() => null);
        path = f?.stdout?.split("\n")[0];
      }
      if (!path) return null;
      const base = (s.cwd && (await this.repoRoot(s.cwd))) || s.cwd || home();
      st = { sessionId: s.sessionId, path, base, offset: null, steps: [], open: new Map(), prompt: null,
        found: new Map(), seq: 0, planDirty: true, want: null, lastTask: null, lastPhase: null,
        turn: { at: null, steps: 0, errors: 0, seen: false, prompt: null }, lastAt: null, turns: [] };
      this.sessions.set(s.sessionId, st);
    }
    await this.readNew(st);
    return st;
  }

  // Every Claude agent running a superpowers plan, as shared "tasks.progress":
  // { <address>: { done, total, working } }, for the agents list's X/Y labels.
  async progressAll() {
    const out = {};
    for (const a of agents()) {
      if (a.app !== "claude-code") continue;
      try {
        const st = await this.sessionOf(a);
        const want = st && (await this.sessionPlan(st));
        const d = want && (await load(repoOf(want.plan ?? want.dir), want, st.lastTask));
        if (!d?.tasks?.length) continue;
        out[a.address] = { done: d.tasks.filter((x) => x.state === "done").length, total: d.tasks.length,
          working: d.tasks.some((x) => x.state === "working") };
      } catch {}
    }
    // setShared redraws every mod: publish only a change.
    if (JSON.stringify(out) !== JSON.stringify(shared("tasks.progress") ?? {})) setShared("tasks.progress", out);
  }

  // The followed agent, its session and (with `withActivity`) its last steps, into `next`.
  async follow(next, withActivity) {
    const a = this.followed();
    next.agent = a;
    if (!a || a.app !== "claude-code") return;
    const st = await this.sessionOf(a);
    if (!st) return;
    next.session = { sessionId: st.sessionId, path: st.path };
    if (!withActivity) return;
    next.act = { prompt: st.prompt, steps: st.steps.slice(), spinner: null, turn: { ...st.turn }, lastAt: st.lastAt, turns: st.turns.slice() };
    // Claude Code's own spinner line ("✢ Proofing… (1m 6s · ↓ 6.2k tokens)"), from the screen.
    if (a.status === "working") {
      const sc = await exec("hc", ["read", a.address, "--lines", "40"], { timeout: 5000 }).catch(() => null);
      for (const l of (sc?.stdout ?? "").split("\n").reverse()) {
        const m = /^\s*\S\s+([A-Z][^\s(]*…)\s*(?:\(([^)]*)\))?/.exec(l);
        if (m) {
          const parts = (m[2] ?? "").split(" · ").map((x) => x.trim());
          next.act.spinner = { verb: m[1], time: parts.find((x) => /^\d+[hms]( \d+[ms])?$/.test(x)) ?? null, tokens: parts.find((x) => /tokens/.test(x)) ?? null };
          break;
        }
      }
    }
  }

  // Reads only what the log gained since last time. The first read starts TAIL_BYTES from the
  // end for steps, takes the last prompt from the log's "last-prompt" records, and greps the
  // whole log once for plan paths.
  async readNew(st) {
    const size = Number((await exec("stat", ["-f", "%z", st.path]).catch(() => null))?.stdout?.trim());
    if (!size || size === st.offset) return;
    let skipFirst = false;
    if (st.offset == null || size < st.offset) {
      st.steps = []; st.open = new Map(); st.found = new Map(); st.seq = 0; st.planDirty = true; st.lastTask = null; st.lastPhase = null;
      st.turn = { at: null, steps: 0, errors: 0, seen: false, prompt: null }; st.lastAt = null; st.turns = [];
      // Plan paths, and agent dispatches naming a task (the last one is the task in progress).
      const g = await exec("grep", ["-E", "superpowers/(plans/|sdd)|Task [0-9]", st.path], { timeout: 10000 }).catch(() => null);
      for (const line of (g?.stdout ?? "").split("\n")) {
        let d; try { d = JSON.parse(line); } catch { continue; }
        mention(st.found, d, st.base, st.seq++);
        if (d.type === "assistant" && !d.isSidechain && Array.isArray(d.message?.content)) {
          for (const x of d.message.content) if (x.type === "tool_use") { const n = taskOf(x); if (n != null) { st.lastTask = n; st.lastPhase = phaseOf(x); } }
        }
      }
      const lp = await exec("grep", ["-F", "\"type\":\"last-prompt\"", st.path], { timeout: 10000 }).catch(() => null);
      for (const line of (lp?.stdout ?? "").split("\n")) {
        try { const d = JSON.parse(line); if (d.lastPrompt) st.prompt = oneLine(d.lastPrompt); } catch {}
      }
      st.offset = Math.max(0, size - TAIL_BYTES);
      skipFirst = st.offset > 0; // starts mid-line
    }
    const r = await exec("tail", ["-c", `+${st.offset + 1}`, st.path], { timeout: 10000 }).catch(() => null);
    const text = r?.stdout ?? "";
    const end = text.lastIndexOf("\n");
    if (end < 0) return; // only a line still being written
    const chunk = text.slice(0, end + 1);
    st.offset += utf8Len(chunk);
    const lines = chunk.split("\n");
    if (skipFirst) lines.shift();
    for (const line of lines) {
      if (!line) continue;
      let d; try { d = JSON.parse(line); } catch { continue; }
      if (line.includes("superpowers/") && mention(st.found, d, st.base, st.seq)) st.planDirty = true;
      st.seq++;
      consume(st, d);
    }
  }

  // The plan the session owned last ({plan} or {dir}); recomputed when new paths showed up.
  async sessionPlan(st) {
    if (!st.planDirty) return st.want;
    const best = new Map(); // plan path -> { score, seq, dir }
    for (const [p, v] of st.found) {
      if (v.score < 2) continue; // reading a plan doesn't make it this session's
      let plan = p, dir = null;
      if (p.includes("/.superpowers/sdd")) {
        // A workspace stands for its plan.
        dir = p;
        const marker = ((await readTextFile(`${p}/plan-path`).catch(() => null)) ?? "").trim();
        const ref = marker || parseLedger((await readTextFile(`${p}/progress.md`).catch(() => null)) ?? "").plan;
        if (!ref) continue;
        plan = ref.startsWith("/") ? ref : `${repoOf(p)}/${ref}`;
      } else if ((await readTextFile(p).catch(() => null)) == null) continue; // named, but not there
      const prev = best.get(plan);
      best.set(plan, {
        score: Math.max(prev?.score ?? 0, v.score), seq: Math.max(prev?.seq ?? -1, v.seq),
        dir: dir ?? prev?.dir ?? null,
      });
    }
    // The one it owned last: a plan it wrote and handed off since replaces an older SDD run.
    const top = [...best].sort((a, b) => b[1].seq - a[1].seq || b[1].score - a[1].score)[0];
    st.want = top ? (top[1].dir ? { plan: top[0], dir: top[1].dir } : { plan: top[0] }) : null;
    st.planDirty = false;
    return st.want;
  }

  toggle(key, cx, report) {
    if (this.expanded.has(key)) this.expanded.delete(key);
    else {
      this.expanded.add(key);
      if (report && !this.reports.has(report)) {
        cx.spawn(async (cx) => { this.reports.set(report, (await readTextFile(report).catch(() => null)) ?? ""); cx.notify(); });
      }
    }
    cx.notify();
  }

  // The expanded part under a row: markdown, selectable.
  detail(t, id, md) {
    return div().ml(34).mt(2).mb(8).p(10).rounded(6).bg(t.surface).border_1().border_color(t.border)
      .text_size(12).text_color(t.foreground)
      .child(TextView.markdown(id, md).selectable(true));
  }

  stepMarkdown(st) {
    if (st.kind === "text") return st.full;
    const out = st.output == null ? (st.running ? "_running\u2026_" : "")
      : st.output.trim() ? `**${st.error ? "Error" : "Output"}**\n\n${fence(st.output.split("\n").slice(-40).join("\n"))}` : "_no output_";
    return `${st.detail}\n\n${out}`;
  }

  taskMarkdown(task) {
    const parts = [];
    if (task.ledgerLine) parts.push(`**Ledger:** ${task.ledgerLine}`);
    if (task.report) {
      const r = this.reports.get(task.report);
      parts.push(r == null ? "_Loading report\u2026_" : `**Report**\n\n${clip(r)}`);
    }
    if (task.body) parts.push(`**Plan**\n\n${clip(task.body, 8000)}`);
    return parts.join("\n\n---\n\n") || "_Nothing more in the plan for this task._";
  }

  togglePanel() {
    const panel = find(layout(), "panel"), body = find(layout(), "panel-body");
    if (!panel || !body?.children?.some((c) => c.id === "tasks")) return;
    if (!panel.hidden && body.active === "tasks") return run("layout.hide", { id: "panel" });
    run("layout.select", { stack: "panel-body", child: "tasks" });
    run("layout.show", { id: "panel" });
  }

  counts() {
    const tasks = this.data?.tasks ?? [];
    return { done: tasks.filter((x) => x.state === "done").length, total: tasks.length };
  }

  render(cx) {
    // A switch of agent or folder (another space, tab or pane) refreshes now, not on the next tick.
    const key = `${this.followed()?.address ?? ""}|${location() ?? ""}`;
    if (key !== this.followKey) {
      if (this.followKey !== undefined) cx.timer.after(1, (cx) => this.refresh(cx));
      this.followKey = key;
    }
    return props()?.compact ? this.renderChip() : this.renderPanel();
  }

  renderChip() {
    const t = theme();
    const { done, total } = this.counts();
    const panel = find(layout(), "panel"), body = find(layout(), "panel-body");
    const on = panel && !panel.hidden && body?.active === "tasks";
    const working = this.data?.tasks?.some((x) => x.state === "working");
    // Painted like the tab bar it sits in (as the Pomodoro chip is): its colour and bottom line.
    // Left-aligned in a block just wider than the pill, so it sits as close to Simulator as the
    // tab bar's own buttons sit to each other.
    return h_flex().id("tasks-chip").size_full().items_center().justify_start()
      .child(h_flex().id("tasks-chip-btn").min_w(67).justify_center().h(26).px(8).gap(5).items_center().rounded(6).text_size(12)
        .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
        .on_click(() => this.togglePanel())
        .child(working ? svg(SPINNER).size(12).text_color(t.working).spin(900) : svg(ICON("list")).size(14))
        .child(total ? `${done}/${total}` : "Tasks"));
  }

  mono(el) {
    const f = settings()?.font_family;
    return f ? el.font_family(f) : el;
  }

  indicator(t, a) {
    return a.status === "working" ? svg(SPINNER).flex_none().size(11).text_color(t.working).spin(900)
      : div().flex_none().size(7).rounded(4).bg(t[a.status] ?? t.muted);
  }

  // One segment per task: done, working, or still to do.
  bar(t, states, h = 6) {
    return h_flex().gap(3).children(states.map((s) => div().flex_1().h(h).rounded(2)
      .bg(s === "done" ? t.done : s === "working" ? t.working : t.border)));
  }

  setTab(tab, cx) {
    this.tab = tab;
    cx.notify();
    if (tab === "agents") this.refresh(cx);
  }

  // Claude Code's spinner, redrawn natively: the glyph cycling and a highlight running along the
  // verb (each letter has a lit copy over it that shows only on its frames).
  glyph() {
    return div().flex_none().w(10).text_color(CLAUDE).frames(GLYPHS, 120);
  }

  shimmer(verb) {
    const chars = [...verb], n = chars.length + 10;
    return h_flex().children(chars.map((c, i) => div().relative().text_color(CLAUDE).child(c)
      .child(div().absolute().top_0().left_0().text_color(CLAUDE_LIT)
        .frames(Array.from({ length: n }, (_, f) => (Math.abs(f - i) <= 1 ? c : "")), 70))));
  }

  // Who the Activity and Plan tabs are about.
  renderStrip(t) {
    const a = this.agent, branch = branchOf(a);
    // While it works: Claude Code's own spinner line (its verb, time and tokens).
    const sp = a.status === "working" ? this.act?.spinner : null;
    return h_flex().flex_none().px(14).py(8).gap(8).items_center().border_b(1).border_color(t.border).bg(t.surface)
      .child(this.indicator(t, a))
      .child(div().flex_1().min_w(0).truncate().font_semibold().child(a.title || a.tab_name || a.address))
      .when(Boolean(branch), (el) => el.child(this.mono(div().flex_none().max_w(170).truncate().px(6).py(1).rounded(4)
        .border_1().border_color(t.border).text_size(10).text_color(t.muted)).child(branch ?? "")))
      .child(sp ? h_flex().flex_none().gap(6).items_center().text_size(11)
          .child(h_flex().gap(5).items_center().child(this.glyph()).child(this.shimmer(sp.verb)))
          .when(Boolean(sp.time || sp.tokens), (el) => el.child(div().text_color(t.muted).child([sp.time, sp.tokens].filter(Boolean).join(" \u00b7 "))))
        : div().flex_none().text_size(11).text_color(t[a.status] ?? t.muted).child(statusText(a)));
  }

  // Shown while the panel is pinned to an agent other than the one it would follow by focus.
  renderPinned(t) {
    const nat = this.natural();
    return h_flex().flex_none().px(14).py(6).gap(8).items_center().border_b(1).border_color(t.border).bg(t.selected)
      .child(svg(WC("pin")).flex_none().size(12).text_color(t.accent))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted)
        .child(nat ? `Pinned. Focused agent: ${nat.title || nat.tab_name || nat.address}` : "Pinned to this agent"))
      .child(div().id("unpin").flex_none().px(8).py(2).rounded(5).bg(t.accent).text_size(11).font_semibold().text_color(t.accent_foreground)
        .on_click((_e, cx) => { this.pin = null; cx.notify(); this.refresh(cx); })
        .child(nat ? "Back to focused" : "Unpin"));
  }

  // The session as one scrolling timeline, turn after turn, opened on the current one: the prompt,
  // each step with its tool and time, and, once the turn is over, what it took.
  renderActivity(t) {
    const a = this.agent, act = this.act;
    const say = (text) => [div().text_color(t.dim).child(text)];
    if (!a) return say("No agent in this tab");
    if (a.app !== "claude-code") return say(`${a.program?.name ?? a.app ?? "Agent"}: activity is only read for Claude Code`);
    if (!act) return say("No session log found");
    const working = a.status === "working", blocked = a.status === "blocked";
    const box = (inner) => h_flex().flex_none().size(20).mt(3).rounded(5).bg(t.raised).items_center().justify_center().child(inner);
    const rail = (mark, line) => v_flex().flex_none().w(20).items_center().child(mark)
      .when(line, (el) => el.child(div().flex_1().w(1).mt(3).bg(t.border)));
    const row = (st, i, list, tail) => {
      const open = this.expanded.has(st.key), text = st.kind === "text";
      const live = st.running && working, wait = st.running && blocked;
      const mark = text ? div().flex_none().size(7).mt(9).rounded(4).bg(t.foreground)
        : box(live ? svg(SPINNER).size(11).text_color(t.working).spin(900)
          : wait ? div().size(7).rounded(4).bg(t.blocked)
          : svg(toolIcon(st.tool ?? "")).size(11).text_color(st.error ? t.blocked : t.muted));
      const time = text ? "" : st.ms != null ? fmtDur(st.ms) : (live || wait) && st.at ? fmtDur(Date.now() - st.at, true) : "";
      return v_flex().id(`step-${st.key}`)
        .child(div().id(`step-row-${st.key}`).flex().flex_row().items_stretch().gap(10).px(4).rounded(5)
          .hover((h) => h.bg(t.hover)).on_click((_e, cx) => this.toggle(st.key, cx))
          .child(rail(mark, i < list.length - 1 || tail))
          .child(div().flex_1().min_w(0).pt(text ? 3 : 4).pb(text ? 10 : 8).text_size(text ? 13 : 12)
            .text_color(text || live || wait ? t.foreground : st.error ? t.blocked : t.muted)
            .child(wait ? `Waiting for you: ${st.text}` : st.text))
          .when(Boolean(time), (el) => el.child(this.mono(div().flex_none().pt(5).text_size(10)
            .text_color(live ? t.working : wait ? t.blocked : t.dim)).child(time))))
        .when(open, (el) => el.child(this.detail(t, `step-md-${st.key}`, this.stepMarkdown(st))));
    };
    // One list, oldest turn first: each turn is its prompt, its steps and, once over, what it took.
    // The current turn fills the view (its prompt at the top, earlier turns a scroll up): with the
    // last item, the list's bottom margin and what it scrolls to, it is as tall as the view.
    const out = [], now = [];
    const turns = [...act.turns, { key: "now", prompt: act.prompt, at: act.turn.at, endAt: act.lastAt, steps: act.steps,
      count: act.turn.steps, errors: act.turn.errors, seen: act.turn.seen, now: true }];
    for (const tn of turns) {
      const to = tn.now ? now : out;
      if (tn.prompt) to.push(v_flex().mb(10).px(12).py(9).gap(3).rounded(8).bg(t.surface).border_1().border_color(t.border)
        .child(h_flex().gap(8).text_size(10).text_color(t.dim)
          .child(div().font_semibold().child("YOU"))
          .when(Boolean(tn.at), (el) => el.child(clock(tn.at))))
        .child(div().text_size(13).child(tn.prompt)));
      to.push(...tn.steps.map((st, i) => row(st, i, tn.steps, false)));
      if (tn.count && !(tn.now && (working || blocked))) to.push(h_flex().mt(6).mb(tn.now ? 0 : 4).pt(8).px(4).gap(10).items_center()
        .border_t(1).border_color(t.border).text_size(11).text_color(t.muted)
        .child(div().flex_1().child(`${tn.count}${tn.seen ? "" : "+"} step${tn.count === 1 && tn.seen ? "" : "s"}`))
        .child(tn.errors ? div().text_color(t.blocked).child(`${tn.errors} failed`)
          : h_flex().gap(4).items_center().text_color(t.done).child(svg(WC("check")).size(11)).child("no errors"))
        .when(Boolean(tn.at && tn.endAt), (el) => el.child(this.mono(div().text_size(10).text_color(t.dim)).child(fmtDur(tn.endAt - tn.at)))));
      else if (!tn.now) to.push(div().h(4));
    }
    out.push(v_flex().pt(14).min_h(Math.max(0, this.scroll.viewport_size().height - 14)).children(now), div().h(14));
    return out;
  }

  renderPlan(t) {
    const d = this.data, rp = d ? null : this.repoPlan, a = this.agent;
    const row = (plan) => {
      const nextN = plan.tasks.find((x) => x.state === "pending")?.n;
      return (task) => {
        const key = `task-${plan.file}-${task.n}`, open = this.expanded.has(key);
        const click = (_e, cx) => this.toggle(key, cx, task.report);
        const more = (el) => el.when(open, (el) => el.child(this.detail(t, `${key}-md`, this.taskMarkdown(task))));
        if (task.state === "working") {
          const items = task.items ?? [];
          const phases = plan === d && d.started && this.phase ? [["implement", "Implement"], ["spec", "Spec review"], ["quality", "Quality review"]] : [];
          return more(v_flex().id(key).my(6).p(12).gap(10).rounded(8).bg(t.surface).border_1().border_color(t.working)
            .child(h_flex().id(`${key}-row`).gap(10).items_center().on_click(click)
              .child(svg(SPINNER).flex_none().size(15).text_color(t.working).spin(900))
              .child(div().flex_1().min_w(0).text_size(13).font_semibold().child(task.name))
              .child(div().flex_none().text_size(11).text_color(t.muted)
                .child(`Task ${task.n}${task.steps ? ` \u00b7 ${task.checked}/${task.steps}` : ""}`)))
            .when(phases.length > 0, (el) => el.child(h_flex().gap(6).items_center().text_size(11).children(phases.flatMap(([id, label], i) => [
              ...(i ? [div().text_color(t.dim).child("\u203a")] : []),
              id === this.phase ? div().px(8).py(1).rounded(9).bg(t.working).text_color(t.background).font_semibold().child(label)
                : div().px(8).py(1).rounded(9).border_1().border_color(t.border).text_color(t.muted).child(label)]))))
            .when(items.length > 0, (el) => el.child(v_flex().gap(5).children(items.map((it) => h_flex().gap(9).items_start()
              .child(h_flex().flex_none().size(13).mt(2).rounded(3).border_1().border_color(it.checked ? t.working : t.dim).items_center().justify_center()
                .when(it.checked, (el) => el.bg(t.working).child(svg(WC("check")).size(9).text_color(t.background))))
              .child(div().flex_1().min_w(0).text_color(it.checked ? t.muted : t.foreground).child(plain(it.text))))))));
        }
        const done = task.state === "done";
        const sha = done ? /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/.exec(task.ledgerLine ?? "")?.[0].slice(0, 7) : null;
        return more(v_flex().id(key)
          .child(h_flex().id(`${key}-row`).min_h(28).py(4).px(4).gap(10).items_start().rounded(5)
            .hover((h) => h.bg(t.hover)).on_click(click)
            .child(div().pt(1).flex_none().child(done ? svg(ICON("done")).size(15).text_color(t.done) : svg(ICON("pending")).size(15).text_color(t.dim)))
            .child(div().flex_1().min_w(0).text_size(13).text_color(done ? t.muted : t.foreground).child(task.name))
            .when(Boolean(sha), (el) => el.child(this.mono(div().flex_none().px(6).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.muted)).child(sha ?? "")))
            .when(!done && task.n === nextN, (el) => el.child(div().flex_none().pt(2).text_size(10).font_semibold().text_color(t.dim).child("NEXT")))
            .when(!done, (el) => el.child(this.mono(div().flex_none().pt(2).text_size(10).text_color(t.dim)).child(String(task.n))))));
      };
    };
    const head = (plan) => {
      const done = plan.tasks.filter((x) => x.state === "done").length;
      return v_flex().gap(8).pb(8)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(15).font_semibold().child(plan.title))
          .child(div().flex_none().text_size(12).text_color(t.muted).child(`${done} of ${plan.tasks.length} done`)))
        .child(this.bar(t, plan.tasks.map((x) => x.state)));
    };
    if (d) {
      const steps = a?.status === "working" ? (this.act?.steps ?? []) : [];
      const live = [...steps].reverse().find((s) => s.running);
      const state = d.tasks.length && d.tasks.every((x) => x.state === "done") ? "Done" : d.tasks.some((x) => x.state === "working") ? "Running" : d.started ? "Paused" : "Planned";
      return [
        ...(live ? [h_flex().id("plan-live").mb(12).px(10).py(7).gap(10).items_center().rounded(7).bg(t.surface).border_1().border_color(t.border)
          .hover((h) => h.bg(t.hover)).on_click((_e, cx) => this.setTab("activity", cx))
          .child(svg(SPINNER).flex_none().size(12).text_color(t.working).spin(900))
          .child(div().flex_1().min_w(0).truncate().child(live.text))
          .when(Boolean(live.at), (el) => el.child(this.mono(div().flex_none().text_size(10).text_color(t.working)).child(fmtDur(Date.now() - live.at, true))))
          .child(svg(WC("chevron-right")).flex_none().size(12).text_color(t.dim))] : []),
        head(d),
        h_flex().pb(8).gap(8).items_center()
          .child(this.mono(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim)).child(d.file ? d.file.slice((repoOf(d.file) ?? "").length + 1) : ""))
          .child(div().flex_none().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(state)),
        ...(d.tasks.length ? d.tasks.map(row(d)) : [div().text_color(t.dim).child("No \"### Task N:\" headings in the plan")]),
      ];
    }
    if (rp) return [
      v_flex().p(12).gap(4).rounded(8).border_1().border_dashed().border_color(t.input)
        .child(head(rp))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(11).text_color(t.muted).child(`Latest plan in ${basename(this.root)}. This session has not touched it.`))
          .child(div().id("repo-plan").flex_none().px(9).py(3).rounded(5).border_1().border_color(t.input).text_size(11)
            .hover((h) => h.bg(t.hover)).on_click((_e, cx) => { this.showRepo = !this.showRepo; cx.notify(); })
            .child(this.showRepo ? "Hide tasks" : "Show tasks"))),
      ...(this.showRepo ? [div().h(8), ...rp.tasks.map(row(rp))] : []),
    ];
    return [v_flex().py(40).px(24).gap(8).items_center()
      .child(svg(ICON("list")).size(24).text_color(t.dim))
      .child(div().text_size(13).font_semibold().child("This session has no plan"))
      .when(Boolean(this.note), (el) => el.child(div().text_color(t.muted).child(this.note ?? "")))];
  }

  // Every agent, who needs you first. A click pins the panel to that agent.
  renderAgents(t) {
    if (!this.all) return [div().text_color(t.dim).child("Loading\u2026")];
    if (!this.all.length) return [div().text_color(t.dim).child("No agents running")];
    const cur = this.agent?.address;
    // The agent Herdr has focused, read live: it can differ from the one this panel follows.
    const focus = agents().find((x) => x.focused)?.address;
    return [
      ...this.all.map(({ a, line, states }) => v_flex().id(`agent-${a.address}`).mb(10).p(12).gap(8).rounded(8).bg(a.address === focus ? t.selected : t.surface).border_1()
        .border_color(a.address === focus ? t.accent : a.status === "blocked" ? t.blocked : a.address === cur ? t.input : t.border)
        .hover((h) => h.bg(t.hover))
        .on_click((_e, cx) => { this.pin = a.address; this.tab = "activity"; cx.notify(); this.refresh(cx); })
        .child(h_flex().gap(8).items_center()
          .child(this.indicator(t, a))
          .child(div().flex_1().min_w(0).truncate().font_semibold().child(a.title || a.tab_name || a.address))
          .when(a.address === focus, (el) => el.child(div().flex_none().px(7).rounded(9).bg(t.accent).text_size(10).font_semibold().text_color(t.accent_foreground).child("Focused")))
          .when(a.address === cur, (el) => el.child(div().flex_none().px(7).rounded(9).border_1().border_color(t.input).text_size(10).text_color(t.muted).child("Following")))
          .child(div().flex_none().text_size(11).text_color(t[a.status] ?? t.muted).child(statusText(a))))
        .when(Boolean(line), (el) => el.child(div().truncate().text_color(a.status === "blocked" ? t.foreground : t.muted).child(line ?? "")))
        .when(Boolean(states), (el) => el.child(h_flex().gap(10).items_center()
          .child(div().flex_1().child(this.bar(t, states ?? [], 5)))
          .child(div().flex_none().text_size(11).text_color(t.muted).child(`${(states ?? []).filter((s) => s === "done").length}/${(states ?? []).length}`))))
        .child(this.mono(div().text_size(10).text_color(t.muted)).child([a.space_name, branchOf(a)].filter(Boolean).join(" / ")))),
      div().text_size(11).text_color(t.dim).child("Sorted by who needs you first. Click a card to follow that agent."),
    ];
  }

  renderPanel() {
    const t = theme();
    const d = this.data, a = this.agent, list = agents();
    const { done, total } = this.counts();
    const needs = list.filter((x) => x.status === "blocked").length;
    const tab = (id, label, count, color) => h_flex().id(`tab-${id}`).h(22).px(9).gap(5).items_center().rounded(5).text_size(11).font_medium()
      .text_color(this.tab === id ? t.foreground : t.muted).when(this.tab === id, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.setTab(id, cx))
      .child(label)
      .when(Boolean(count), (el) => el.child(this.mono(div().text_size(10).text_color(color ?? t.dim)).child(String(count))));
    const close = h_flex().id("tasks-close").size(22).items_center().justify_center().rounded(5).text_color(t.muted)
      .hover((s) => s.bg(t.hover)).on_click(() => run("layout.hide", { id: "panel" }))
      .child(svg("mods/pane/close.svg").size(12));
    const body = this.tab === "agents" ? this.renderAgents(t) : this.tab === "plan" ? this.renderPlan(t) : this.renderActivity(t);
    // Activity follows its newest step: if the list was near its end, or shows another agent or a
    // new turn now, it goes to the new end.
    const follow = this.tab === "activity", sc = this.scroll;
    if (follow && body.length) {
      const atEnd = sc.offset().y + sc.viewport_size().height >= sc.content_size().height - 32;
      const shown = `${a?.address}:${this.act?.turn.at}`;
      if (atEnd || this.scrolled !== shown) sc.scroll_to_item(body.length - 1);
      this.scrolled = shown;
    }
    const where = a ? [a.space_name, branchOf(a)].filter(Boolean).join(" / ") : this.root ? basename(this.root) : "";
    const left = this.tab === "agents" ? `${list.length} agent${list.length === 1 ? "" : "s"}`
      : this.tab === "plan" && d?.file ? `${basename(repoOf(d.file) ?? "")} / ${basename(d.file)}` : where;
    const right = this.tab === "agents" ? (needs ? `${needs} need${needs === 1 ? "s" : ""} you` : "")
      : this.tab === "plan" ? (total ? `${done}/${total} done` : "")
      : this.act ? `${this.act.turn.steps}${this.act.turn.seen ? "" : "+"} step${this.act.turn.steps === 1 && this.act.turn.seen ? "" : "s"}` : "";
    return v_flex().id("root").on_size_change((_size, cx) => cx.notify()).size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border)
      .text_size(12).text_color(t.foreground)
      .child(h_flex().h(42).flex_none().px(14).gap(12).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(13).font_semibold().child("Tasks"))
        .child(h_flex().p(2).gap(2).rounded(7).bg(t.chrome)
          .child(tab("activity", "Activity"))
          .child(tab("plan", "Plan", total ? `${done}/${total}` : ""))
          .child(tab("agents", "Agents", list.length, needs ? t.blocked : null)))
        .child(div().flex_1())
        .child(close))
      .when(this.tab !== "agents" && Boolean(a), (el) => el.child(this.renderStrip(t)))
      .when(this.tab !== "agents" && Boolean(a) && a.address === this.pin && this.natural()?.address !== this.pin, (el) => el.child(this.renderPinned(t)))
      .child(v_flex().id(`tasks-body-${this.tab}`).flex_1().min_h(0).overflow_y_scrollbar()
        .when(follow, (el) => el.track_scroll(sc)).px(14).pt(14).when(!follow, (el) => el.pb(14)).children(body))
      .child(h_flex().flex_none().px(14).h(36).items_center().gap(8).border_t(1).border_color(t.border).text_size(11).text_color(t.muted)
        .child(div().flex_1().min_w(0).truncate().child(left))
        .when(Boolean(right), (el) => el.child(div().flex_none().text_color(this.tab === "agents" ? t.blocked : t.dim).child(right))));
  }
}
