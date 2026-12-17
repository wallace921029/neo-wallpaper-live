#!/usr/bin/env bash
# Runs every headless scenario and checks the invariants each one exists to
# protect, then prints one PASS/FAIL line per check.
#
#   tools/regression.sh [scenario ...]        default: all of them
#
# Each scenario runs in its own throwaway headless GNOME Shell; your session is
# never touched. Takes roughly 100 s per scenario.
set -uo pipefail

T="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUTDIR="$T/out/regression"
SCENARIOS=("$@")
[[ ${#SCENARIOS[@]} -eq 0 ]] && SCENARIOS=(smoke soak autopause pin sleep switch geom appgrid glass glassfloat)

rm -rf "$OUTDIR"; mkdir -p "$OUTDIR"

# The fill maths first, on its own: the harness cannot produce a fractional
# monitor scale or a client that draws its own shadows, so those inputs are
# only ever exercised here.
printf '\033[1;34m==>\033[0m fill maths\n'
gjs -m "$T/fit-test.js" || FIT_FAILED=1

for sc in "${SCENARIOS[@]}"; do
    printf '\033[1;34m==>\033[0m running %s\n' "$sc"
    bash "$T/headless-test.sh" "$sc" > "$OUTDIR/$sc.txt" 2>&1
    # Keep the shell log next to the table for the checks below.
    run_out=$(grep -o 'out=[^ ]*' "$OUTDIR/$sc.txt" | head -1 | cut -d= -f2)
    [[ -n "$run_out" && -f "$run_out/shell.log" ]] && cp "$run_out/shell.log" "$OUTDIR/$sc.log"
    # Per-sample status, for the invariants the table has no column for.
    if [[ -n "$run_out" ]]; then mkdir -p "$OUTDIR/$sc"; cp "$run_out"/*.json "$OUTDIR/$sc/" 2>/dev/null; fi
done

echo
python3 - "$OUTDIR" "${SCENARIOS[@]}" <<'PY'
import glob, json, os, re, sys

outdir, scenarios = sys.argv[1], sys.argv[2:]
COLS = "t step pos drop playing layers pid win ipc d0 d1".split()
# Harmless and unrelated to this extension: a GI annotation mismatch in
# NetworkManager's typelib that GNOME Shell itself trips over at startup.
LOG_ALLOW = ("NM.Object",)

results = []
def check(scenario, name, ok, detail=""):
    results.append((scenario, name, bool(ok), detail))

def rows(scenario):
    path = os.path.join(outdir, f"{scenario}.txt")
    if not os.path.exists(path):
        return []
    out = []
    for line in open(path):
        if not re.match(r"^\s*\d+\.\d\s", line):
            continue
        parts = line.split(None, 11)
        if len(parts) < 11:
            continue
        row = dict(zip(COLS, parts[:11]))
        row["note"] = parts[11].strip() if len(parts) > 11 else ""
        out.append(row)
    return out

def statuses(scenario):
    """Every per-sample status the run left behind, oldest first."""
    out = []
    for path in sorted(glob.glob(os.path.join(outdir, scenario, "*.json"))):
        try:
            out.append((os.path.basename(path)[:-5], json.load(open(path))))
        except (ValueError, OSError):
            pass
    return out

def uncovered(status):
    """Layers the video does not fill, as 'sample:monitor(edges)'.

    In cover and stretch the clone must reach every edge of its layer; a gap
    means the fill maths mislaid the video (this is what a mistaken shadow
    inset did: it shifted the video up and left by the window's position on
    screen, baring the right-hand and bottom edges).
    """
    if status.get("fillMode") == "contain" or not status.get("playing"):
        return []
    bad = []
    for entry in status.get("layerBoxes") or []:
        # Hidden layers (the desktop behind the overview) are not laid out
        # until they show again, so only what is on screen can be judged.
        if not entry.get("mapped", True) or not entry["clone"]:
            continue
        if None in entry["layer"] or None in entry["clone"]:
            bad.append(f'{entry["monitor"]}(unallocated)')
            continue
        lx, ly, lw, lh = entry["layer"]
        cx, cy, cw, ch = entry["clone"]
        edges = "".join(name for name, slack in
                        (("L", -cx), ("T", -cy), ("R", cx + cw - lw), ("B", cy + ch - lh))
                        if slack < -1)
        if edges:
            bad.append(f'{entry["monitor"]}({edges})')
    return bad

def pause_flags(row):
    """ipc column is '<hwdec>/<extension-reported>/<directly-queried>'."""
    bits = row["ipc"].split("/")
    if len(bits) != 3:
        return None, None, None
    hw, ext, direct = bits
    return hw, ext.startswith("P"), direct.startswith("P")

for sc in scenarios:
    r = rows(sc)
    check(sc, "scenario produced samples", len(r) >= 5, f"{len(r)} rows")
    if not r:
        continue

    log = os.path.join(outdir, f"{sc}.log")
    bad = []
    if os.path.exists(log):
        # The glass scenarios also run the real Ubuntu Dock, which logs its own
        # "widget is not in the stage" criticals while it starts up. Those are
        # not ours; what glass is answerable for is everything after it turns on.
        glassy = sc.startswith("glass")
        started = not glassy
        for line in open(log, errors="replace"):
            if "[NeoWallpaperLive] glass on" in line:
                started = True
            if started and re.search(r"JS ERROR|CRITICAL", line) and not any(a in line for a in LOG_ALLOW):
                bad.append(line.strip())
    check(sc, "no JS errors or criticals" + (" once glass is on" if glassy else ""),
          not bad, bad[0][:90] if bad else "")

    playing = [x for x in r if x["playing"] == "True"]
    check(sc, "hardware decoding in use whenever playing",
          all(pause_flags(x)[0] in ("vaapi", "err") for x in playing),
          ",".join(sorted({pause_flags(x)[0] for x in playing})))
    check(sc, "one video layer per monitor while playing",
          all(x["layers"] in ("2", "5") for x in playing),
          ",".join(sorted({x["layers"] for x in playing})))
    # T1: the extension's own IPC link must agree with a direct query.
    disagree = [x["step"] for x in r
                if pause_flags(x)[1] is not None and pause_flags(x)[1] != pause_flags(x)[2]]
    check(sc, "status pause matches mpv's real state (T1 ipc)", not disagree, ",".join(disagree))

    gaps = [f"{tag}:{b}" for tag, st in statuses(sc) for b in uncovered(st)]
    check(sc, "video fills every layer edge to edge", not gaps, ",".join(gaps[:3]))

    by_step = {x["step"]: x for x in r}

    if sc == "smoke":
        note = by_step.get("stealth", {}).get("note", "")
        check(sc, "renderer hidden from window lists and dock (T-stealth)",
              '"actors":0' in note and '"tab":0' in note and '"running":[]' in note, note[:70])
        check(sc, "exit stops playback", by_step.get("exit", {}).get("playing") == "False")
        check(sc, "start resumes playback", by_step.get("start", {}).get("playing") == "True")

    if sc == "soak":
        pos = [float(x["pos"]) for x in r if re.match(r"^[\d.]+$", x["pos"])]
        stuck = [i for i in range(1, len(pos)) if abs(pos[i] - pos[i - 1]) < 0.01]
        check(sc, "playback advances at every sample", not stuck, f"{len(stuck)} stalls")
        check(sc, "no dropped frames", all(x["drop"] == "0" for x in r),
              ",".join(sorted({x["drop"] for x in r})))

    if sc == "autopause":
        want_paused = ("b-max1", "p1", "cov-on", "a-fs")
        want_playing = ("s1", "cov-off", "b-kill", "a-unfs", "s2")
        for step in want_paused:
            check(sc, f"paused at '{step}' (T2)", pause_flags(by_step.get(step, {"ipc": "//"}))[1] is True)
        for step in want_playing:
            check(sc, f"playing at '{step}' (T2)", pause_flags(by_step.get(step, {"ipc": "//"}))[1] is False)

    if sc == "pin":
        off = [x["step"] for x in r if not x["win"].startswith("m0/") and not x["step"].startswith("force")]
        check(sc, "renderer stays on the largest monitor (T3)", not off, ",".join(off))
        # The pin must not reach for a restart when move_to_monitor works.
        check(sc, "pinning does not restart the renderer (T14)",
              len({x["pid"] for x in r}) == 1, ",".join(sorted({x["pid"] for x in r})))
        forced = [x for x in r if x["step"].startswith("force")]
        check(sc, "forcing it onto the small monitor really shrinks the buffer",
              all(x["win"].startswith("m1/1280x1024") for x in forced),
              ",".join(x["win"] for x in forced))

    if sc == "sleep":
        pids = {x["step"]: x["pid"] for x in r}
        check(sc, "suspend pauses the renderer (T4)",
              pause_flags(by_step.get("suspend", {"ipc": "//"}))[1] is True)
        check(sc, "resume restarts playback (T4)",
              pause_flags(by_step.get("resume", {"ipc": "//"}))[1] is False)
        check(sc, "a healthy renderer is not restarted on resume (T4)",
              pids.get("s1") == pids.get("w1"), f'{pids.get("s1")} -> {pids.get("w1")}')
        check(sc, "a hung renderer is detected and replaced (T4)",
              pids.get("h1") not in (None, "-") and pids.get("h1") != pids.get("s1"),
              f'{pids.get("s1")} -> {pids.get("h1")}')

    if sc == "geom":
        # The point of the scenario: the renderer really is inset from its
        # monitor on both axes, or the check above proves nothing.
        rects = [st["rendererRects"] for _, st in statuses(sc) if st.get("rendererRects")]
        docked = [f for f in (r["frame"] for r in rects) if f[0] > 0 and f[1] > 0]
        check(sc, "the dock strut really insets the renderer (geom)", docked,
              str(docked[0]) if docked else "never inset")

    if sc == "appgrid":
        def previews(step):
            m = re.search(r"w=([\d,]*) bg=([\d,]*)", by_step.get(step, {}).get("note", ""))
            if not m or not m.group(1):
                return None, None
            return [int(v) for v in m.group(1).split(",")], [int(v) for v in m.group(2).split(",")]
        ref, _ = previews("ag-off")
        check(sc, "app grid previews measured without the video", ref, str(ref))
        for step in ("ag-on", "ag-on2"):
            w, bg = previews(step)
            same = bool(ref and w and len(w) == len(ref) and all(abs(a - b) <= 2 for a, b in zip(w, ref)))
            check(sc, f"video leaves the app grid previews their size at '{step}'", same, f"{w} vs {ref}")
            check(sc, f"background asks for no size of its own at '{step}'", bg is not None and not any(bg), str(bg))

    if sc == "glass":
        def targets(step):
            """(panel, dock, docks) from a GINFO sample: [name, effect on?, radius, brightness, style]."""
            m = re.match(r"(\[.*\]) docks=(\d+)", by_step.get(step, {}).get("note", ""))
            if not m:
                return None, None, 0
            items = {t[0]: t for t in json.loads(m.group(1))}
            return items.get("panelBox"), items.get("dashtodockBox"), int(m.group(2))
        def tint(panel):
            m = re.search(r"cls=(\w+) alpha=(\d+)", panel[4]) if panel else None
            return (m.group(1) == "true", int(m.group(2))) if m else (None, None)
        def settings(step):
            return by_step.get(step, {}).get("note", "").strip("' ")
        def last_word(step):
            """While the extension is off the status columns are empty and the
            table does not split cleanly; the shell's answer is still the last word."""
            for line in open(os.path.join(outdir, f"{sc}.txt")):
                bits = line.split()
                if len(bits) > 1 and bits[1] == step:
                    return bits[-1].strip("'")
            return ""
        def detail(step):
            m = re.search(r"panel=([\d.]+) dock=([\d.]+)", by_step.get(step, {}).get("note", ""))
            return (float(m.group(1)), float(m.group(2))) if m else (None, None)

        p0, d0, n0 = targets("g0")
        check(sc, "nothing is attached while glass is off", p0 and d0 and p0[1] is None and d0[1] is None and n0 == 1,
              f"{p0} {d0} docks={n0}")
        check(sc, "the dock starts at its own defaults", settings("dock") == "DEFAULT 0.80", settings("dock"))

        p1, d1, _ = targets("g1")
        check(sc, "glass on: the top bar is blurred and tinted (0.35)",
              bool(p1) and p1[1] is True and p1[2] == 40 and tint(p1) == (True, 89), f"{p1}")
        check(sc, "glass on: the dock is blurred", bool(d1) and d1[1] is True and d1[2] == 40, f"{d1}")
        check(sc, "glass on: the dock is set to fixed translucency", settings("dock-on") == "FIXED 0.35", settings("dock-on"))

        # Detail left in a pattern of white bars laid under each: a blur flattens
        # them, a bar that only turned translucent keeps them sharp.
        (p_b0, d_b0), (p_b40, d_b40) = detail("m-b0"), detail("m-b40")
        check(sc, "radius 0 leaves the bars visible through both (control)",
              bool(p_b0 and d_b0) and p_b0 > 40 and d_b0 > 40, f"panel={p_b0} dock={d_b0}")
        check(sc, "radius 40 flattens them under the top bar",
              bool(p_b0 and p_b40 is not None) and p_b40 < 0.5 * p_b0, f"{p_b0} -> {p_b40}")
        check(sc, "radius 40 flattens them under the dock",
              bool(d_b0 and d_b40 is not None) and d_b40 < 0.2 * d_b0, f"{d_b0} -> {d_b40}")

        p2, _, _ = targets("g2")
        check(sc, "changing the opacity retints the top bar (0.15)", tint(p2) == (True, 38), f"{p2}")

        p3, d3, _ = targets("g3")
        check(sc, "overview: the top bar steps aside (no blur, clear)",
              bool(p3) and p3[1] is False and tint(p3) == (True, 0), f"{p3}")
        check(sc, "overview: the dock stays glass", bool(d3) and d3[1] is True, f"{d3}")
        p4, _, _ = targets("g4")
        check(sc, "leaving the overview brings the top bar glass back",
              bool(p4) and p4[1] is True and tint(p4) == (True, 38), f"{p4}")

        check(sc, "disabling the extension gives the dock its settings back",
              last_word("dock-ext-off") == "DEFAULT", last_word("dock-ext-off"))
        p6, d6, n6 = targets("g6")
        check(sc, "re-enabling the extension re-applies glass",
              bool(p6 and d6) and p6[1] is True and d6[1] is True and n6 == 1, f"{p6} {d6}")
        check(sc, "re-applied dock tint follows the current opacity", settings("dock-ext-on") == "FIXED 0.15",
              settings("dock-ext-on"))

        def draw_flag(step):
            m = re.search(r"draw=(\d+)", by_step.get(step, {}).get("note", ""))
            return int(m.group(1)) if m else None
        # Mutter's partial repaints make the blur read its own old output, so
        # glass switches clipped redraws off (draw flag 2) and puts them back.
        check(sc, "clipped redraws are untouched while glass is off", draw_flag("f-base") == 0, str(draw_flag("f-base")))
        check(sc, "glass on: clipped redraws are switched off", draw_flag("f-on") == 2, str(draw_flag("f-on")))
        check(sc, "glass redraw clipped: they come back", draw_flag("f-clipped") == 0, str(draw_flag("f-clipped")))
        check(sc, "glass redraw full: they go off again", draw_flag("f-full") == 2, str(draw_flag("f-full")))
        check(sc, "re-enabling the extension switches them off again", draw_flag("f-ext") == 2, str(draw_flag("f-ext")))
        check(sc, "glass off: clipped redraws are restored", draw_flag("f-off") == 0, str(draw_flag("f-off")))

        p5, d5, _ = targets("g5")
        check(sc, "glass off: effects removed and the bar is solid again",
              bool(p5 and d5) and p5[1] is None and d5[1] is None and tint(p5) == (False, 255), f"{p5} {d5}")
        check(sc, "glass off: the dock is exactly as it was", settings("dock-off") == "DEFAULT 0.80", settings("dock-off"))
        check(sc, "glass never warns", "glass:" not in open(log, errors="replace").read().replace("[NeoWallpaperLive] glass on", "").replace("[NeoWallpaperLive] glass off", "") if os.path.exists(log) else True)

    if sc == "glassfloat":
        def note(step):
            return by_step.get(step, {}).get("note", "")
        def geo(step):
            """(dock background extents, corner radius, backdrop count, backdrop extents)."""
            m = re.search(r"bg=([\d,-]+) r=(\d+) backdrops=(\d+) backdrop=([\d,-]+|none)", note(step))
            return (m.group(1), int(m.group(2)), int(m.group(3)), m.group(4)) if m else (None, None, None, None)
        def dock_effect(step):
            m = re.match(r"(\[.*\]) docks=", note(step))
            return {t[0]: t for t in json.loads(m.group(1))}.get("dashtodockBox") if m else None
        def shape(step):
            m = re.search(r"corners=([\d.,]+) margin=([\d.]+) inside=([\d.]+)", note(step))
            return ([float(c) for c in m.group(1).split(",")], float(m.group(2)), float(m.group(3))) if m else (None, None, None)

        bg0, r0, n0, _ = geo("geo0")
        check(sc, "Panel mode off: the dock is a rounded pill", r0 is not None and r0 > 0, f"r={r0}")
        check(sc, "no backdrop while glass is off", n0 == 0, f"backdrops={n0}")
        d1 = dock_effect("g1")
        check(sc, "glass on: the dock is blurred", bool(d1) and d1[1] is True and d1[2] == 40, f"{d1}")
        _, margin_off, _ = shape("m-off")
        _, _, inside_b0 = shape("m-b0")
        check(sc, "radius 0 leaves the bars visible inside the pill (control)",
              inside_b0 is not None and inside_b0 > 20, f"inside={inside_b0}")
        for g, m in (("geo1", "m-on"), ("geo2", "m-back")):
            bg, _, n, back = geo(g)
            check(sc, f"one backdrop, exactly on the pill ({g})", n == 1 and back == bg, f"bg={bg} backdrop={back} n={n}")
            corners, margin, inside = shape(m)
            check(sc, f"nothing changes outside the rounded corners ({m})",
                  corners is not None and max(corners) < 1, f"{corners}")
            check(sc, f"the margin beside the pill stays sharp ({m})",
                  margin is not None and margin_off and margin > 0.9 * margin_off, f"{margin_off} -> {margin}")
            check(sc, f"the bars inside the pill are flattened ({m})",
                  inside is not None and inside_b0 and inside < 0.2 * inside_b0, f"{inside_b0} -> {inside}")
        bgp, rp, np_, backp = geo("geo-panel")
        dp = dock_effect("g-panel")
        check(sc, "Panel mode on: the backdrop follows the full-height dock",
              rp == 0 and np_ == 1 and backp == bgp and bool(dp) and dp[1] is True, f"bg={bgp} r={rp} backdrop={backp} {dp}")
        _, _, n_off, _ = geo("geo-off")
        d5 = dock_effect("g5")
        check(sc, "glass off: the backdrop is gone", n_off == 0 and bool(d5) and d5[1] is None, f"backdrops={n_off} {d5}")
        check(sc, "glass never warns", "glass:" not in open(log, errors="replace").read().replace("[NeoWallpaperLive] glass on", "").replace("[NeoWallpaperLive] glass off", "") if os.path.exists(log) else True)

    if sc == "switch":
        pids = {x["pid"] for x in r}
        check(sc, "changing the video keeps the same process (T5)", len(pids) == 1, ",".join(sorted(pids)))
        bufs = [by_step.get(s, {}).get("win", "") for s in ("s1", "b1", "s2", "b2")]
        check(sc, "buffer follows the new video size (T5)",
              bufs[0].endswith("1280x720") and bufs[1].endswith("2560x1440") and
              bufs[2].endswith("1280x720") and bufs[3].endswith("2560x1440"), " ".join(bufs))

width = max(len(n) for _, n, _, _ in results)
failed = 0
current = None
for sc, name, ok, detail in results:
    if sc != current:
        print(f"\n\033[1m{sc}\033[0m")
        current = sc
    mark = "\033[32mPASS\033[0m" if ok else "\033[31mFAIL\033[0m"
    failed += not ok
    print(f"  {mark}  {name.ljust(width)}  {detail}")

print(f"\n{len(results) - failed}/{len(results)} checks passed")
sys.exit(1 if failed else 0)
PY
scenarios_ok=$?
exit $(( scenarios_ok || ${FIT_FAILED:-0} ))
