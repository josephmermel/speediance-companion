(() => {
  "use strict";

  // First "A" day of the current A/B split. Everything before it belongs to the
  // previous program and is left out. Every two workout days, counted back from
  // the most recent one, form one complete A+B program (one data point).
  const SPLIT_START = "2026-09-16";
  const WINDOW_KEY = "gmcoach_momentum_window";
  const RECENT_WINDOW = 4; // programs used by the "Last 4" momentum view
  const FETCH_CONCURRENCY = 6;
  const STRENGTH_COLORS = 5; // --ex-1 .. --ex-5 in style.css

  const { api, showView, toast, escapeHtml, isAuthError, requireNewToken, enterWorkoutsView } = window.GMCoach;

  const dash = {
    programs: [], // [{days: [older, newer]}], oldest first
    muscles: [], // [{name, exercises: [...], series: [vol|null per program]}]
    unit: "kg",
    window: readWindowPref(),
    openExercises: new Set(), // groupIds with their full chart expanded
    showValues: new Set(), // chart keys showing per-point value labels
  };

  const body = document.getElementById("progress-body");

  // ---------------- Preferences ----------------

  function readWindowPref() {
    try {
      return localStorage.getItem(WINDOW_KEY) === "recent" ? "recent" : "all";
    } catch (_) {
      return "all";
    }
  }

  function writeWindowPref(v) {
    try {
      localStorage.setItem(WINDOW_KEY, v);
    } catch (_) {
      /* storage unavailable: preference just won't persist */
    }
  }

  // ---------------- Data ----------------

  // GM Manager occasionally drops a connection, so dashboard reads (which fan
  // out to ~30 requests) retry once and run a few at a time.
  async function apiRetry(path) {
    try {
      return await api(path);
    } catch (e) {
      if (e.status !== 0) throw e;
      return api(path);
    }
  }

  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
  }

  // ---------------- Local cache ----------------
  //
  // GM Manager takes 5-10s per request, and a full load is ~30 of them. Almost
  // all of it is immutable: an exercise's muscle never changes, and a finished
  // day's volume never changes. So the raw data is kept in localStorage, the
  // dashboard draws from it immediately, and a sync only fetches what's new:
  // the session list, plus volume history for exercises that have a workout
  // day the cache hasn't seen (today is always re-checked, as it may still be
  // in progress).

  const CACHE_KEY = "gmcoach_dash_cache_v1";

  function accountKey() {
    let t = "";
    try {
      t = localStorage.getItem("gmcoach_token") || "";
    } catch (_) {
      /* no storage */
    }
    let h = 0;
    for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
    return String(h);
  }

  function emptyStore() {
    return { account: accountKey(), unit: "kg", sessions: null, muscleOf: {}, uniOf: {}, vol: {}, maxW: {}, checked: {} };
  }

  function loadStore() {
    try {
      const st = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (st && st.account === accountKey()) {
        // Caches saved before max weight was tracked: keep the muscle lookups,
        // re-fetch the histories once to pick up maxWeight.
        if (!st.maxW) {
          st.maxW = {};
          st.checked = {};
        }
        // Caches saved before strength tracking: exercise info is re-fetched
        // once to learn which movements are single-arm/leg.
        if (!st.uniOf) st.uniOf = {};
        return st;
      }
    } catch (_) {
      /* unreadable cache: start over */
    }
    return emptyStore();
  }

  function saveStore(st) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(st));
    } catch (_) {
      /* storage full or blocked: next visit just loads from scratch */
    }
  }

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  // Per-session strength numbers from the set log:
  // - e1rm: the best estimated one-rep max of any set, by the Epley formula
  //   weight x (1 + reps / 30). Speediance's own oneRepMax is missing for
  //   many sessions and often isn't recomputed after a load increase, while
  //   this responds to both more weight and more reps at the same weight.
  // - wr: sum of weight x reps, compared with Speediance's volume to tell
  //   whether the logged weight is per handle or for the whole bar.
  function setStats(setLog) {
    let e1rm = null;
    let wr = 0;
    for (const set of setLog || []) {
      if (!(set.weight > 0) || !(set.reps > 0)) continue;
      e1rm = Math.max(e1rm || 0, set.weight * (1 + set.reps / 30));
      wr += set.weight * set.reps;
    }
    return { e1rm, wr };
  }

  // Fetches whatever the store is missing and returns the updated store.
  async function sync(st, onProgress) {
    const sessionsData = await apiRetry(`/sessions?from=${SPLIT_START}&includeExercises=true`);
    st.unit = sessionsData.unit || "kg";
    st.sessions = (sessionsData.sessions || [])
      .filter((s) => s.detailType === "template" || s.detailType === "course")
      .map((s) => ({
        date: s.date,
        exercises: (s.exercises || [])
          .filter((e) => e.groupId != null)
          .map((e) => ({ groupId: e.groupId, name: e.name, ...setStats(e.setLog) })),
      }));

    const daysOf = new Map(); // groupId -> Set of days performed
    for (const s of st.sessions) {
      for (const e of s.exercises) {
        if (!daysOf.has(e.groupId)) daysOf.set(e.groupId, new Set());
        daysOf.get(e.groupId).add(s.date);
      }
    }
    const today = todayStr();
    const todo = [...daysOf.entries()].filter(([gid, days]) => {
      const checked = new Set(st.checked[gid] || []);
      return !(gid in st.muscleOf) || !(gid in st.uniOf) || [...days].some((d) => d === today || !checked.has(d));
    });

    let done = 0;
    if (onProgress) onProgress(done, todo.length);
    await mapLimit(todo, FETCH_CONCURRENCY, async ([gid, days]) => {
      if (!(gid in st.muscleOf) || !(gid in st.uniOf)) {
        const c = await apiRetry(`/exercises/${gid}`);
        st.muscleOf[gid] = c.muscle || (c.muscles && c.muscles[0]) || "Other";
        st.uniOf[gid] = !!c.unilateral;
      }
      const checked = new Set(st.checked[gid] || []);
      if ([...days].some((d) => d === today || !checked.has(d))) {
        const hist = await apiRetry(`/exercises/${gid}/history?limit=200`);
        const vol = {};
        const maxW = {};
        for (const h of hist.history || []) {
          if (h.totalCapacity != null) vol[h.dayStr] = (vol[h.dayStr] || 0) + h.totalCapacity;
          if (h.maxWeight != null) maxW[h.dayStr] = Math.max(maxW[h.dayStr] || 0, h.maxWeight);
        }
        st.vol[gid] = vol;
        st.maxW[gid] = maxW;
        st.checked[gid] = [...days].filter((d) => d !== today);
      }
      done++;
      if (onProgress) onProgress(done, todo.length);
    });

    saveStore(st);
    return st;
  }

  // Builds programs and the muscle -> exercise -> series model from the store.
  function buildModel(st) {
    dash.unit = st.unit || "kg";
    const sessions = st.sessions || [];

    // Two sessions on one date are one workout day.
    const daysNewestFirst = [...new Set(sessions.map((s) => s.date))].sort().reverse();
    const programs = [];
    for (let i = 0; i + 1 < daysNewestFirst.length; i += 2) {
      programs.push({ days: [daysNewestFirst[i + 1], daysNewestFirst[i]] });
    }
    // An odd day left over at the start is half a program; it's dropped
    // rather than plotted as a fake dip for the muscles it didn't train.
    programs.reverse();
    const programOfDay = new Map();
    programs.forEach((p, idx) => p.days.forEach((d) => programOfDay.set(d, idx)));

    // Exercises in first-seen order (oldest session first) so muscle groups
    // and their exercises appear in the order the program runs them.
    const exercises = new Map();
    for (const s of [...sessions].sort((a, b) => (a.date < b.date ? -1 : 1))) {
      if (!programOfDay.has(s.date)) continue;
      for (const e of s.exercises) {
        if (!exercises.has(e.groupId)) {
          exercises.set(e.groupId, { groupId: e.groupId, name: e.name || `#${e.groupId}`, days: new Set(), sets: {} });
        }
        exercises.get(e.groupId).days.add(s.date);
        exercises.get(e.groupId).sets[s.date] = e;
      }
    }

    const list = [...exercises.values()];
    for (const ex of list) {
      ex.muscle = st.muscleOf[ex.groupId] || "Other";
      // vol holds Speediance's own per-day volume (totalCapacity) for the
      // movement, which already accounts for drop-offs and partial reps.
      const vol = st.vol[ex.groupId] || {};
      const maxW = (st.maxW && st.maxW[ex.groupId]) || {};
      ex.series = programs.map(() => null);
      ex.maxWeight = programs.map(() => null); // heaviest load in the program
      ex.e1rm = programs.map(() => null); // best estimated 1RM, per side
      ex.perSide = perSideFactor(ex, vol, st);
      for (const d of ex.days) {
        const idx = programOfDay.get(d);
        if (vol[d] != null) ex.series[idx] = (ex.series[idx] || 0) + vol[d];
        if (maxW[d] != null) ex.maxWeight[idx] = Math.max(ex.maxWeight[idx] || 0, maxW[d]);
        const e1 = ex.sets[d] && ex.sets[d].e1rm;
        if (e1) ex.e1rm[idx] = Math.max(ex.e1rm[idx] || 0, e1 * ex.perSide);
      }
    }

    const muscles = new Map();
    for (const ex of list) {
      if (!ex.series.some((v) => v != null)) continue;
      if (!muscles.has(ex.muscle)) muscles.set(ex.muscle, { name: ex.muscle, exercises: [] });
      muscles.get(ex.muscle).exercises.push(ex);
    }
    for (const m of muscles.values()) {
      m.series = programs.map((_, i) => {
        const vals = m.exercises.map((ex) => ex.series[i]).filter((v) => v != null);
        return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
      });
      m.strength = strengthIndex(m.exercises, programs.length);
    }

    dash.programs = programs;
    dash.muscles = [...muscles.values()];
  }

  // Converts an exercise's logged weight to weight per side. Dual-handle
  // movements already log the weight of one handle (Speediance's volume is
  // then 2 x weight x reps), and single-arm/leg movements log one side. A
  // bar, rope or belt logs the whole load shared by both sides, so it's halved.
  function perSideFactor(ex, vol, st) {
    let ratio = null;
    for (const d of ex.days) {
      const s = ex.sets[d];
      if (s && s.wr > 0 && vol[d] > 0) {
        ratio = vol[d] / s.wr;
        break;
      }
    }
    if (st.uniOf[ex.groupId]) return 1;
    if (ratio != null) return ratio > 1.5 ? 1 : 0.5;
    return 1;
  }

  // Chain-linked strength index for a muscle group. Between consecutive
  // programs, each exercise done in both contributes its change in estimated
  // 1RM (as a log ratio); the group's step is the average of those, and the
  // steps are chained. Working in ratios puts a 20 kg raise and a 70 kg
  // deadlift on equal footing, and an exercise swapped in or out just joins
  // or leaves the average instead of making the line jump.
  // Returns cumulative log levels (null before the first data point) and,
  // per exercise, its own line anchored to the index where it first appears.
  function strengthIndex(exercises, n) {
    const level = new Array(n).fill(null);
    let cur = null;
    for (let i = 0; i < n; i++) {
      const present = exercises.filter((ex) => ex.e1rm[i]);
      if (!present.length) continue;
      if (cur == null) cur = 0;
      else {
        const steps = present.filter((ex) => i > 0 && ex.e1rm[i - 1]).map((ex) => Math.log(ex.e1rm[i] / ex.e1rm[i - 1]));
        if (steps.length) cur += steps.reduce((a, b) => a + b, 0) / steps.length;
      }
      level[i] = cur;
    }
    const lines = exercises
      .map((ex) => {
        const first = ex.e1rm.findIndex((v) => v);
        if (first < 0) return null;
        const anchor = level[first] || 0;
        return { ex, level: ex.e1rm.map((v) => (v ? anchor + Math.log(v / ex.e1rm[first]) : null)) };
      })
      .filter(Boolean);
    // Colour follows the exercise (first-seen order), never its rank. Past
    // the five muted colours an exercise stays neutral grey.
    lines.forEach((l, k) => {
      l.ex.strSlot = k < STRENGTH_COLORS ? k : null;
    });
    return { level, lines };
  }

  // ---------------- Metrics ----------------

  // Growth rate per program from a least-squares fit of log(volume) against
  // program index. Using the fit instead of first-vs-last keeps one off day
  // from swinging the number, and working in log space makes it a percentage,
  // so a small muscle and a big one are compared on the same footing.
  function growth(series) {
    const start = dash.window === "recent" ? Math.max(0, series.length - RECENT_WINDOW) : 0;
    const pts = [];
    for (let i = start; i < series.length; i++) if (series[i] > 0) pts.push([i, Math.log(series[i])]);
    if (pts.length < 2) return null;
    const n = pts.length;
    const mx = pts.reduce((a, p) => a + p[0], 0) / n;
    const my = pts.reduce((a, p) => a + p[1], 0) / n;
    let sxy = 0;
    let sxx = 0;
    for (const [x, y] of pts) {
      sxy += (x - mx) * (y - my);
      sxx += (x - mx) * (x - mx);
    }
    const b = sxy / sxx;
    const a = my - b * mx;
    return {
      pct: (Math.exp(b) - 1) * 100,
      n,
      start: pts[0][0],
      end: pts[n - 1][0],
      fit: (i) => Math.exp(a + b * i),
    };
  }

  function totalSeries() {
    return dash.programs.map((_, i) => {
      const vals = dash.muscles.map((m) => m.series[i]).filter((v) => v != null);
      return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
    });
  }

  function lastValue(series) {
    for (let i = series.length - 1; i >= 0; i--) if (series[i] != null) return { value: series[i], index: i };
    return null;
  }

  // ---------------- Formatting ----------------

  function fmtVol(v) {
    return Math.round(v).toLocaleString();
  }

  function fmtWeight(v) {
    return String(Math.round(v * 10) / 10);
  }

  function fmtPct(p) {
    const r = Math.round(p * 10) / 10;
    return (r > 0 ? "+" : "") + r.toFixed(1) + "%";
  }

  function shortDate(dayStr) {
    const [y, m, d] = dayStr.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function programLabel(p) {
    return `${shortDate(p.days[0])} – ${shortDate(p.days[1])}`;
  }

  function trendClass(pct) {
    if (pct == null || Math.abs(pct) < 0.5) return "flat";
    return pct > 0 ? "up" : "down";
  }

  function trendPill(g, suffix = "/program") {
    if (!g) return `<span class="trend-pill flat">—</span>`;
    const cls = trendClass(g.pct);
    const arrow = cls === "up" ? "▲" : cls === "down" ? "▼" : "◆";
    return `<span class="trend-pill ${cls}">${arrow} ${fmtPct(g.pct)}<span class="trend-pill-unit">${suffix}</span></span>`;
  }

  // ---------------- Charts ----------------

  // Line chart drawn at the container's real pixel width so text and dots
  // stay crisp. The y-axis is fitted to the data (not zero-based): a 5% gain
  // on 3,800 kg is the whole story and would vanish against a zero baseline.
  //
  // `weights` (max weight per program) adds a thin strip under the plot that
  // shares its x positions: a step line on its own fitted scale, plus a value
  // row where changes carry ▲/▼. Every program where the max weight went up
  // is tinted down through both the plot and the strip, so a volume dip
  // inside a tinted column reads as "heavier load", and a dip outside one as
  // a possible loss of strength. A separate strip (not a second y-axis on the
  // same plot) means the two lines can't cross and suggest a false link.
  function lineChart({ series, key, height = 132, showTrend = true, weights = null }) {
    const w = Math.max(240, chartWidth());
    const vals = series.filter((v) => v != null);
    if (vals.length === 0) return `<div class="chart-empty">No data</div>`;
    const wts = weights && weights.some((v) => v != null) ? weights : null;
    const padL = 6;
    const padR = 6;
    const padT = 22;
    const plotTop = padT;
    // Bottom-up with a weight strip: dates, weight values, the strip, a gap.
    const stripH = 26;
    const stripBot = height - 34;
    const stripTop = stripBot - stripH;
    const plotBot = wts ? stripTop - 12 : height - 22;
    const g = showTrend ? growth(series) : null;

    let lo = Math.min(...vals);
    let hi = Math.max(...vals);
    if (g) {
      for (let i = g.start; i <= g.end; i++) {
        lo = Math.min(lo, g.fit(i));
        hi = Math.max(hi, g.fit(i));
      }
    }
    const span = hi - lo || hi * 0.1 || 1;
    lo -= span * 0.12;
    hi += span * 0.12;
    const y = (v) => plotTop + (1 - (v - lo) / (hi - lo)) * (plotBot - plotTop);

    const n = series.length;
    const x = (i) => (n === 1 ? w / 2 : padL + 10 + (i * (w - padL - padR - 20)) / (n - 1));
    const slot = n === 1 ? 60 : (w - padL - padR - 20) / (n - 1);
    const showVals = dash.showValues.has(key);

    // Value labels sit above their point, flipping below near the top edge.
    const labelY = (py) => (py - 9 < plotTop - 8 ? py + 16 : py - 9);

    let path = "";
    let pen = false;
    series.forEach((v, i) => {
      if (v == null) {
        pen = false;
        return;
      }
      path += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });

    const trend = g
      ? `<line class="lc-trend" x1="${x(g.start)}" y1="${y(g.fit(g.start))}" x2="${x(g.end)}" y2="${y(g.fit(g.end))}" />`
      : "";

    let strip = "";
    let legend = "";
    if (wts) {
      // Change vs the previous program that had this exercise.
      const change = wts.map(() => 0);
      let prev = null;
      wts.forEach((v, i) => {
        if (v == null) return;
        if (prev != null) change[i] = Math.abs(v - prev) < 0.01 ? 0 : Math.sign(v - prev);
        prev = v;
      });

      const known = wts.filter((v) => v != null);
      let wlo = Math.min(...known);
      let whi = Math.max(...known);
      const wspan = whi - wlo || Math.max(1, whi * 0.1);
      // The lightest load sits about a third of the way up, so even it reads
      // as a filled step.
      wlo -= wspan * 0.6;
      whi += wspan * 0.1;
      const wy = (v) => stripTop + (1 - (v - wlo) / (whi - wlo)) * stripH;

      // A small arrow just above the strip marks each program where the max
      // weight changed, so a volume dip right above an ▲ reads as "heavier load".
      const arrows = wts
        .map((v, i) => {
          if (!change[i]) return "";
          const ax = x(i);
          const tip = stripTop - 10;
          const base = stripTop - 4;
          const d = change[i] > 0 ? `M${ax - 4},${base}L${ax},${tip}L${ax + 4},${base}Z` : `M${ax - 4},${tip}L${ax},${base}L${ax + 4},${tip}Z`;
          return `<path class="lc-warrow" d="${d}" />`;
        })
        .join("");

      // Step line: a load holds until the next program changes it. The area
      // under it is filled so each run reads as a step.
      let d = "";
      let area = "";
      let lastX = null;
      const closeArea = () => {
        if (lastX != null) area += `V${stripBot}Z`;
      };
      wts.forEach((v, i) => {
        if (v == null) {
          closeArea();
          lastX = null;
          return;
        }
        const px = x(i).toFixed(1);
        const py = wy(v).toFixed(1);
        if (lastX == null) {
          d += `M${px},${py}`;
          area += `M${px},${stripBot}V${py}`;
        } else {
          d += `H${px}V${py}`;
          area += `H${px}V${py}`;
        }
        lastX = x(i);
      });
      closeArea();
      const wDots = wts
        .map((v, i) =>
          v == null
            ? ""
            : `<g><title>${programLabel(dash.programs[i])}: max ${fmtWeight(v)} ${dash.unit}</title><circle class="lc-wdot" cx="${x(i)}" cy="${wy(v)}" r="2.5" /></g>`
        )
        .join("");

      // Value row: every value when there's room, otherwise thinned like the
      // dates - but a change is always labelled.
      const wStep = slot >= 30 ? 1 : Math.max(1, Math.ceil(30 / slot));
      const lastW = lastValue(wts);
      const wLabels = wts
        .map((v, i) => {
          if (v == null) return "";
          const show = showVals || change[i] !== 0 || (lastW && i === lastW.index) || (n - 1 - i) % wStep === 0;
          if (!show) return "";
          const cls = change[i] > 0 ? " up" : "";
          return `<text class="lc-wval${cls}" x="${x(i)}" y="${stripBot + 13}">${fmtWeight(v)}</text>`;
        })
        .join("");

      strip = `<path class="lc-warea" d="${area}" /><line class="lc-strip-base" x1="0" y1="${stripBot}" x2="${w}" y2="${stripBot}" />
        <path class="lc-wline" d="${d}" />${wDots}${arrows}${wLabels}`;
      legend = `<div class="lc-legend">
        <span><i class="lg-vol"></i>Volume (${dash.unit})</span>
        <span><i class="lg-w"></i>Max weight (${dash.unit}), strip below</span>
        <span><i class="lg-up">▲</i>Weight changed</span>
      </div>`;
    }

    // Thin the x labels so they never collide: at most ~one per 46px.
    const step = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(w / 46))));
    const last = lastValue(series);
    const dots = series
      .map((v, i) => {
        if (v == null) return "";
        const isLast = last && i === last.index;
        const label = showVals || isLast ? `<text class="lc-val" x="${x(i)}" y="${labelY(y(v))}">${fmtVol(v)}</text>` : "";
        const wt = wts && wts[i] != null ? ` · max ${fmtWeight(wts[i])} ${dash.unit}` : "";
        return `<g><title>${programLabel(dash.programs[i])}: ${fmtVol(v)} ${dash.unit} volume${wt}</title>
          <circle class="lc-hit" cx="${x(i)}" cy="${y(v)}" r="14" />
          <circle class="lc-dot${isLast ? " lc-dot-last" : ""}" cx="${x(i)}" cy="${y(v)}" r="${isLast ? 4.5 : 3.5}" />${label}</g>`;
      })
      .join("");
    const xLabels = dash.programs
      .map((p, i) => {
        if ((n - 1 - i) % step !== 0) return "";
        return `<text class="lc-x" x="${x(i)}" y="${height - 6}">${shortDate(p.days[1])}</text>`;
      })
      .join("");

    return `${legend}<svg class="line-chart" data-key="${key}" width="${w}" height="${height}" viewBox="0 0 ${w} ${height}" role="img">
      <line class="lc-base" x1="0" y1="${plotBot}" x2="${w}" y2="${plotBot}" />
      ${strip}${trend}<path class="lc-line" d="${path}" />${dots}${xLabels}
    </svg>`;
  }

  // Strength chart for a muscle group: the chained index as a bold line,
  // each exercise as a faint line around it, all as "% since start" on one
  // axis (0% = the first program). Points share x positions with the volume
  // chart above so the two read as one timeline.
  function strengthChart(m) {
    const { level, lines } = m.strength;
    const pct = (L) => (L == null ? null : (Math.exp(L) - 1) * 100);
    const combined = level.map(pct);
    const vals = combined.filter((v) => v != null);
    if (vals.length < 2) return "";
    const exLines = lines.map((l) => ({ ...l, pct: l.level.map(pct) }));

    const w = Math.max(240, chartWidth());
    const height = 150;
    const padL = 6;
    const padR = 6;
    const plotTop = 22;
    const plotBot = height - 22;
    const all = [0, ...vals, ...exLines.flatMap((l) => l.pct.filter((v) => v != null))];
    let lo = Math.min(...all);
    let hi = Math.max(...all);
    const span = hi - lo || 10;
    lo -= span * 0.1;
    hi += span * 0.14;
    const y = (v) => plotTop + (1 - (v - lo) / (hi - lo)) * (plotBot - plotTop);
    const n = combined.length;
    const x = (i) => (n === 1 ? w / 2 : padL + 10 + (i * (w - padL - padR - 20)) / (n - 1));
    const key = "s:" + m.name;
    const showVals = dash.showValues.has(key);

    function pathFor(values) {
      let d = "";
      let pen = false;
      values.forEach((v, i) => {
        if (v == null) {
          pen = false;
          return;
        }
        d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
        pen = true;
      });
      return d;
    }

    const exPaths = exLines
      .map(
        (l) =>
          `<path class="lc-str-ex${l.ex.strSlot == null ? "" : " s" + (l.ex.strSlot + 1)}" data-ex="${l.ex.groupId}" d="${pathFor(l.pct)}"><title>${escapeHtml(l.ex.name)}</title></path>`
      )
      .join("");
    const last = lastValue(combined);
    const dots = combined
      .map((v, i) => {
        if (v == null) return "";
        const isLast = last && i === last.index;
        const parts = exLines
          .filter((l) => l.ex.e1rm[i])
          .map((l) => `${l.ex.name}: ${fmtWeight(l.ex.e1rm[i])} ${dash.unit}`)
          .join("\n");
        // The latest label is right-aligned so it isn't clipped at the edge.
        const anchor = isLast && x(i) > w - 30 ? ` style="text-anchor:end"` : "";
        const label =
          showVals || isLast
            ? `<text class="lc-val" x="${isLast && anchor ? x(i) + 4 : x(i)}" y="${y(v) - 9 < plotTop - 8 ? y(v) + 16 : y(v) - 9}"${anchor}>${fmtPct(v)}</text>`
            : "";
        return `<g><title>${programLabel(dash.programs[i])}: ${fmtPct(v)} since start\nEst. 1RM per side:\n${escapeHtml(parts)}</title>
          <circle class="lc-hit" cx="${x(i)}" cy="${y(v)}" r="14" />
          ${isLast || showVals ? `<circle class="lc-str-dot" cx="${x(i)}" cy="${y(v)}" r="${isLast ? 3.5 : 2.5}" />` : ""}${label}</g>`;
      })
      .join("");
    const step = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(w / 46))));
    const xLabels = dash.programs
      .map((p, i) => ((n - 1 - i) % step !== 0 ? "" : `<text class="lc-x" x="${x(i)}" y="${height - 6}">${shortDate(p.days[1])}</text>`))
      .join("");

    return `<svg class="line-chart str-chart" data-key="${key}" width="${w}" height="${height}" viewBox="0 0 ${w} ${height}" role="img">
        <line class="lc-zero" x1="0" y1="${y(0)}" x2="${w}" y2="${y(0)}" />
        <text class="lc-axis" x="${w - 2}" y="${y(0) - 4}" text-anchor="end">start</text>
        ${exPaths}<path class="lc-str" d="${pathFor(combined)}" />${dots}${xLabels}
      </svg>`;
  }

  // Inner width of a dashboard card, so charts fit the card (capped at
  // 640px wide on desktop) rather than the whole page.
  function chartWidth() {
    const card = body.querySelector(".dash-card");
    if (card) {
      const cs = getComputedStyle(card);
      return card.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    }
    return Math.min(body.clientWidth - 28, 640) - 34;
  }

  // Tiny inline trend line for list rows; no axes, last point emphasised.
  function sparkline(series, { w = 72, h = 26, indexed = false } = {}) {
    const g = growth(series);
    const startAt = g ? g.start : 0;
    const pts = series.map((v, i) => (i >= startAt && v != null ? [i, v] : null)).filter(Boolean);
    if (pts.length === 0) return `<svg class="spark" width="${w}" height="${h}"></svg>`;
    const base = pts[0][1];
    const vals = pts.map(([, v]) => (indexed ? (v / base) * 100 : v));
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const n = series.length - startAt;
    const x = (i) => (n <= 1 ? w / 2 : 3 + ((i - startAt) * (w - 6)) / (n - 1));
    const y = (v) => (hi === lo ? h / 2 : 3 + (1 - (v - lo) / (hi - lo)) * (h - 6));
    const d = pts.map(([i], k) => `${k ? "L" : "M"}${x(i).toFixed(1)},${y(vals[k]).toFixed(1)}`).join("");
    const [li] = pts[pts.length - 1];
    const cls = trendClass(g && g.pct);
    return `<svg class="spark spark-${cls}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
      <path d="${d}" /><circle cx="${x(li)}" cy="${y(vals[vals.length - 1])}" r="2.6" /></svg>`;
  }

  // ---------------- Render ----------------

  // ---------------- Body map ----------------

  // Speediance's primary-muscle names -> regions of the body-map drawing
  // (body-map-data.js). Side delts have no region of their own, so they
  // colour the front deltoids; rear delts colour the back deltoids.
  const REGION_OF = {
    "side delts": ["front-deltoids"],
    "front delts": ["front-deltoids"],
    delts: ["front-deltoids", "back-deltoids"],
    shoulders: ["front-deltoids", "back-deltoids"],
    "rear delts": ["back-deltoids"],
    lats: ["upper-back"],
    "upper back": ["upper-back"],
    rhomboids: ["upper-back"],
    traps: ["trapezius"],
    trapezius: ["trapezius"],
    "lower back": ["lower-back"],
    pecs: ["chest"],
    chest: ["chest"],
    biceps: ["biceps"],
    triceps: ["triceps"],
    forearms: ["forearm"],
    abs: ["abs"],
    obliques: ["obliques"],
    quads: ["quadriceps"],
    quadriceps: ["quadriceps"],
    hamstrings: ["hamstring"],
    glutes: ["gluteal"],
    adductors: ["adductor"],
    abductors: ["abductors"],
    calves: ["calves", "left-soleus", "right-soleus"],
  };

  // Front and back views, each region coloured by the fitted growth of the
  // muscle groups drawn there: green for growing, red for shrinking, grey
  // for flat, and the plain body colour for muscles this split doesn't train.
  // The colour scale is shared with the momentum bars below (same maxAbs).
  function bodyMap(maxAbs) {
    const map = window.BODY_MAP;
    if (!map) return "";
    const regions = new Map(); // region -> {muscles: [names], series}
    for (const m of dash.muscles) {
      for (const r of REGION_OF[m.name.toLowerCase()] || []) {
        if (!regions.has(r)) regions.set(r, { muscles: [], series: dash.programs.map(() => null) });
        const reg = regions.get(r);
        reg.muscles.push(m.name);
        m.series.forEach((v, i) => {
          if (v != null) reg.series[i] = (reg.series[i] || 0) + v;
        });
      }
    }

    function fillFor(pct) {
      if (pct == null) return "var(--body-base)";
      const t = Math.min(1, Math.abs(pct) / maxAbs);
      if (Math.abs(pct) < 0.5) return "var(--body-flat)";
      const hue = pct > 0 ? "var(--accent)" : "var(--danger)";
      return `color-mix(in srgb, ${hue} ${Math.round(30 + 70 * t)}%, var(--body-base))`;
    }

    function view(name, items) {
      const polys = items
        .map(({ muscle, points }) => {
          const reg = regions.get(muscle);
          const g = reg ? growth(reg.series) : null;
          const fill = reg ? fillFor(g ? g.pct : null) : "var(--body-base)";
          const tip = reg
            ? reg.muscles
                .map((name) => {
                  const m = dash.muscles.find((mm) => mm.name === name);
                  const mg = growth(m.series);
                  const last = lastValue(m.series);
                  return `${name}|${mg ? fmtPct(mg.pct) + " per program" : "not enough data"}|${last ? fmtVol(last.value) + " " + dash.unit + " latest" : ""}|${trendClass(mg && mg.pct)}`;
                })
                .join(";")
            : "";
          const attrs = reg ? ` class="bm-trained" data-muscle="${escapeHtml(reg.muscles[0])}" data-tip="${escapeHtml(tip)}"` : "";
          return points.map((pts) => `<polygon points="${pts}" style="fill:${fill}"${attrs}></polygon>`).join("");
        })
        .join("");
      return `<figure class="bm-view"><svg viewBox="0 0 100 200" role="img" aria-label="${name} view">${polys}</svg><figcaption>${name}</figcaption></figure>`;
    }

    const lim = Math.round(maxAbs);
    return `<div class="body-map">${view("Front", map.anterior)}${view("Back", map.posterior)}<div class="bm-tip" hidden></div></div>
      <div class="bm-scale"><span>−${lim}%</span><i></i><span>0</span><i class="pos"></i><span>+${lim}%</span><b></b><span>not trained</span></div>`;
  }

  function render() {
    if (dash.programs.length === 0 || dash.muscles.length === 0) {
      body.innerHTML = `<div class="empty-state"><p>No complete A+B program since ${shortDate(SPLIT_START)} yet.</p></div>`;
      return;
    }
    const n = dash.programs.length;
    const total = totalSeries();
    const totalG = growth(total);
    const lastTotal = lastValue(total);
    const latest = dash.programs[n - 1];

    const ranked = dash.muscles
      .map((m) => ({ m, g: growth(m.series) }))
      .sort((a, b) => (b.g ? b.g.pct : -Infinity) - (a.g ? a.g.pct : -Infinity));
    const maxAbs = Math.max(5, ...ranked.filter((r) => r.g).map((r) => Math.abs(r.g.pct)));

    const momentumRows = ranked
      .map(({ m, g }) => {
        const pct = g ? g.pct : 0;
        const width = (Math.abs(pct) / maxAbs) * 50;
        const cls = trendClass(g && g.pct);
        const bar = g
          ? `<div class="mom-bar mom-${cls}" style="${pct >= 0 ? "left:50%" : `left:${50 - width}%`};width:${Math.max(width, 0.8)}%"></div>`
          : "";
        return `<button class="mom-row" data-muscle="${escapeHtml(m.name)}">
          <span class="mom-name">${escapeHtml(m.name)}</span>
          ${sparkline(m.series, { indexed: true, w: 56, h: 22 })}
          <span class="mom-track"><span class="mom-zero"></span>${bar}</span>
          <span class="mom-pct trend-${cls}">${g ? fmtPct(g.pct) : "—"}</span>
        </button>`;
      })
      .join("");

    const windowLabel = dash.window === "recent" ? `last ${Math.min(RECENT_WINDOW, n)} programs` : `all ${n} programs`;

    const sections = dash.muscles.map((m) => renderMuscle(m)).join("");

    body.innerHTML = `
      <div class="dash-summary">
        <div class="dash-kpi">
          <div class="stat-label">Latest program</div>
          <div class="dash-kpi-value">${fmtVol(lastTotal.value)}<span class="stat-latest-unit">${dash.unit}</span></div>
          <div class="stat-sub">${programLabel(latest)}</div>
        </div>
        <div class="dash-kpi">
          <div class="stat-label">Total volume trend</div>
          <div class="dash-kpi-value">${totalG ? `<span class="trend-${trendClass(totalG.pct)}">${fmtPct(totalG.pct)}</span>` : "—"}</div>
          <div class="stat-sub">per program · ${windowLabel}</div>
        </div>
      </div>

      <div class="seg" role="tablist" aria-label="Trend window">
        <button class="seg-btn${dash.window === "all" ? " active" : ""}" data-window="all">All programs</button>
        <button class="seg-btn${dash.window === "recent" ? " active" : ""}" data-window="recent">Last ${RECENT_WINDOW}</button>
      </div>

      <section class="dash-card">
        <div class="muscle-head">
          <h2 class="dash-h2">Total volume</h2>
          ${trendPill(totalG)}
        </div>
        ${lineChart({ series: total, key: "total" })}
      </section>

      <section class="dash-card">
        <h2 class="dash-h2">Muscle momentum</h2>
        <p class="dash-note">Volume growth per A+B program, fitted across ${windowLabel}. Colours and bars share one scale, so small and large muscles compare fairly. Tap a muscle to jump to it.</p>
        ${bodyMap(maxAbs)}
        <div class="mom-list">${momentumRows}</div>
      </section>

      ${sections}

      <p class="dash-foot">${n} programs since ${shortDate(SPLIT_START)} · volume is Speediance's own per-set calculation · tap a chart to show every value</p>
    `;
  }

  function renderMuscle(m) {
    const g = growth(m.series);
    const last = lastValue(m.series);
    const n = dash.programs.length;
    const isCurrent = (ex) => ex.series[n - 1] != null;
    const exRows = [...m.exercises.filter(isCurrent), ...m.exercises.filter((ex) => !isCurrent(ex))]
      .map((ex) => {
        const eg = growth(ex.series);
        const el = lastValue(ex.series);
        const retired = !el || el.index < n - 1;
        const open = dash.openExercises.has(ex.groupId);
        const prev = el ? lastValue(ex.series.slice(0, el.index)) : null;
        const delta = el && prev ? deltaBadge(el.value, prev.value, fmtVol) : "";
        return `<div class="ex-row${retired ? " ex-retired" : ""}${open ? " open" : ""}">
          <button class="ex-row-head" data-ex="${ex.groupId}">
            <span class="ex-row-main">
              <span class="ex-row-name">${ex.strSlot != null ? `<i class="key-dot s${ex.strSlot + 1}"></i>` : ""}${escapeHtml(ex.name)}</span>
              ${
                retired
                  ? `<span class="ex-row-meta">Not in latest program${el ? " · last " + shortDate(dash.programs[el.index].days[1]) : ""}</span>`
                  : ""
              }
              ${el ? `<span class="ex-row-meta ex-stat"><span class="stat-tag">Volume</span>${fmtVol(el.value)} ${dash.unit} ${delta}</span>` : ""}
              ${strengthMeta(ex)}
            </span>
            ${sparkline(ex.series)}
            ${retired ? `<span class="trend-pill flat">retired</span>` : trendPill(eg, "")}
          </button>
          ${open ? `<div class="ex-row-chart">${lineChart({ series: ex.series, weights: ex.maxWeight, key: "ex:" + ex.groupId, height: 196 })}</div>` : ""}
        </div>`;
      })
      .join("");

    return `<section class="dash-card muscle-card" id="muscle-${cssId(m.name)}">
      <div class="muscle-head">
        <div>
          <h2 class="dash-h2">${escapeHtml(m.name)}</h2>
          <div class="muscle-latest">${last ? fmtVol(last.value) : "—"}<span class="stat-latest-unit">${dash.unit} latest</span></div>
        </div>
        ${trendPill(g)}
      </div>
      ${lineChart({ series: m.series, key: "m:" + m.name })}
      ${renderStrength(m)}
      <div class="ex-list">${exRows}</div>
    </section>`;
  }

  // Second meta line on an exercise row: latest estimated 1RM per side and
  // its change since the exercise first appeared.
  // Second stat line on an exercise row, laid out like the volume line:
  // latest estimated 1RM per side and its change since the previous program
  // the exercise was done in.
  function strengthMeta(ex) {
    const lv = ex.e1rm ? lastValue(ex.e1rm) : null;
    if (!lv) return "";
    const prev = lastValue(ex.e1rm.slice(0, lv.index));
    const half =
      ex.perSide === 0.5
        ? `<span class="half" title="Bar, rope or belt: the logged load is shared by both sides, so it is halved">½</span>`
        : "";
    return `<span class="ex-row-meta ex-stat"><span class="stat-tag">1RM</span>${fmtWeight(lv.value)} ${dash.unit}/side${half} ${
      prev ? deltaBadge(lv.value, prev.value, fmtWeight) : ""
    }</span>`;
  }

  // Change since the previous program: ▲/▼ with the difference, coloured
  // like every other trend; "± 0" when it didn't move.
  function deltaBadge(cur, prev, fmt) {
    const d = cur - prev;
    if (fmt(Math.abs(d)) === fmt(0)) return `<span class="trend-delta trend-flat">± 0</span>`;
    const cls = trendClass((d / prev) * 100);
    return `<span class="trend-delta trend-${cls}" title="Change since the previous program">${d > 0 ? "▲ +" : "▼ −"}${fmt(Math.abs(d))}</span>`;
  }

  function renderStrength(m) {
    const chart = strengthChart(m);
    if (!chart) return "";
    const g = growth(m.strength.level.map((L) => (L == null ? null : Math.exp(L))));
    return `<div class="str-block">
      <div class="muscle-head str-head-row">
        <h3 class="dash-h3">Strength <span class="dash-h3-sub">est. 1RM, % since start</span></h3>
        ${trendPill(g)}
      </div>
      ${chart}
    </div>`;
  }

  function cssId(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-");
  }

  // ---------------- Interaction ----------------

  // Body-map tooltip: follows the pointer on hover. On touch, the first tap
  // on a muscle shows its tooltip and a second tap jumps to its section.
  let lastPointer = "mouse";
  let tipFor = null;

  function showTip(poly, clientX, clientY) {
    const map = poly.closest(".body-map");
    const tip = map && map.querySelector(".bm-tip");
    if (!tip) return;
    tip.innerHTML = poly.dataset.tip
      .split(";")
      .map((row) => {
        const [name, stat, latest, cls] = row.split("|");
        return `<div class="bm-tip-row"><b>${escapeHtml(name)}</b><span class="trend-${cls}">${escapeHtml(stat)}</span>${
          latest ? `<small>${escapeHtml(latest)}</small>` : ""
        }</div>`;
      })
      .join("");
    tip.hidden = false;
    const box = map.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = clientX - box.left + 12;
    let top = clientY - box.top - th - 10;
    if (left + tw > box.width) left = clientX - box.left - tw - 12;
    if (top < 0) top = clientY - box.top + 14;
    tip.style.left = Math.max(0, left) + "px";
    tip.style.top = top + "px";
    tipFor = poly.dataset.muscle;
  }

  function hideTip() {
    const tip = body.querySelector(".bm-tip");
    if (tip) tip.hidden = true;
    tipFor = null;
  }

  body.addEventListener("pointerdown", (e) => {
    lastPointer = e.pointerType;
  });
  body.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse") return;
    const poly = e.target.closest(".bm-trained");
    if (poly) showTip(poly, e.clientX, e.clientY);
    else if (tipFor) hideTip();
  });
  body.addEventListener("pointerover", (e) => {
    if (e.pointerType !== "mouse") return;
    const row = e.target.closest(".ex-row-head");
    body.querySelectorAll(".lc-str-ex.hl").forEach((el) => el.classList.remove("hl"));
    body.querySelectorAll(".str-chart.focus").forEach((el) => el.classList.remove("focus"));
    if (row) {
      const card = row.closest(".muscle-card");
      const path = card && card.querySelector(`.lc-str-ex[data-ex="${row.dataset.ex}"]`);
      if (path) {
        path.classList.add("hl");
        path.closest(".str-chart").classList.add("focus");
      }
    }
  });
  body.addEventListener("pointerleave", (e) => {
    // Touch fires pointerleave on every lift; only a mouse really leaves.
    if (e.pointerType === "mouse") hideTip();
  });
  body.addEventListener("scroll", () => {
    if (lastPointer !== "mouse") hideTip();
  });

  body.addEventListener("click", (e) => {
    const poly = e.target.closest(".bm-trained");
    if (poly && lastPointer !== "mouse" && tipFor !== poly.dataset.muscle) {
      showTip(poly, e.clientX, e.clientY);
      return;
    }
    if (!poly && tipFor && lastPointer !== "mouse") hideTip();
    const seg = e.target.closest(".seg-btn");
    if (seg) {
      dash.window = seg.dataset.window;
      writeWindowPref(dash.window);
      render();
      return;
    }
    const mom = e.target.closest(".mom-row, .bm-trained");
    if (mom) {
      const target = document.getElementById("muscle-" + cssId(mom.dataset.muscle));
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    const exHead = e.target.closest(".ex-row-head");
    if (exHead) {
      const id = Number(exHead.dataset.ex);
      if (dash.openExercises.has(id)) dash.openExercises.delete(id);
      else dash.openExercises.add(id);
      rerenderKeepingScroll();
      return;
    }
    const chart = e.target.closest(".line-chart");
    if (chart) {
      const key = chart.dataset.key;
      if (dash.showValues.has(key)) dash.showValues.delete(key);
      else dash.showValues.add(key);
      rerenderKeepingScroll();
    }
  });

  function rerenderKeepingScroll() {
    const top = body.scrollTop;
    render();
    body.scrollTop = top;
  }

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    if (!document.getElementById("view-progress").classList.contains("active") || !dash.programs.length) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(rerenderKeepingScroll, 150);
  });

  const statusEl = document.getElementById("progress-status");
  let syncGeneration = 0;

  function setStatus(text, isError = false) {
    statusEl.hidden = !text;
    statusEl.textContent = text || "";
    statusEl.classList.toggle("error", isError);
  }

  async function enterProgressView() {
    showView("progress");
    const gen = ++syncGeneration;
    const st = loadStore();
    const hasCache = !!st.sessions;

    if (hasCache) {
      buildModel(st);
      render();
      setStatus("Checking for new workouts…");
    } else {
      setStatus("");
      body.innerHTML = `<div class="loading-state"><div class="spinner"></div><p id="dash-load-msg">Loading your workouts…</p></div>`;
    }

    try {
      await sync(st, (done, total) => {
        if (gen !== syncGeneration || total === 0) return;
        const msg = `Loading ${done} / ${total} exercises…`;
        if (hasCache) setStatus(msg);
        else {
          const el = document.getElementById("dash-load-msg");
          if (el) el.textContent = msg;
        }
      });
      if (gen !== syncGeneration) return;
      buildModel(st);
      if (hasCache) rerenderKeepingScroll();
      else render();
      setStatus("");
    } catch (e) {
      if (gen !== syncGeneration) return;
      if (isAuthError(e)) {
        requireNewToken(e);
        return;
      }
      if (hasCache) {
        setStatus("Couldn't update: " + e.message + " · showing saved data", true);
      } else {
        body.innerHTML = `<div class="empty-state"><p>Couldn't load progress.</p><p class="error-text">${escapeHtml(e.message)}</p></div>`;
        toast("Failed to load progress: " + e.message, true);
      }
    }
  }

  window.GMCoach.enterProgressView = enterProgressView;
  document.getElementById("btn-workouts").addEventListener("click", () => enterWorkoutsView());
  document.getElementById("btn-workouts-back").addEventListener("click", enterProgressView);
  document.getElementById("btn-progress-refresh").addEventListener("click", enterProgressView);
})();
