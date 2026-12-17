// Frosted-glass top bar and Ubuntu Dock.
//
// GNOME has no switch for "blur what is behind the panel", but the shell ships
// Shell.BlurEffect (its own lock screen uses it). In BACKGROUND mode the effect
// blurs whatever was already painted underneath the actor -- the wallpaper
// (including our live video clones) and any window passing behind -- and then
// paints the actor on top, so a translucent panel turns into frosted glass.
//
// The top bar takes the shell's effect directly. The dock does not: its dash is
// always painted offscreen, so a BACKGROUND blur anywhere inside it reads an
// empty buffer, and the box around the dash is a plain rectangle, while the
// dock with Panel mode off is a rounded pill with a margin. So the dock gets a
// backdrop: an empty actor at the bottom of that box, kept exactly on the
// dock's visible background, carrying a blur that follows its rounded corners
// (roundblur.js). Nothing else touches layout: the backdrop asks for no size.
//
// The top bar is tinted with a small generated stylesheet (the
// overview rewrites Main.panel's inline style on every open and close, so an
// inline style would not survive it). The dock owns its own background style
// -- its theme manager rewrites it whenever anything changes -- so the dock is
// tinted through its own GSettings instead, with the previous values saved
// and restored.
//
// Blurring "what is behind" reads pixels that were already painted. Mutter
// normally repaints only the small rectangle that changed (a hovered icon, say);
// outside that rectangle the frame buffer still holds the *previous* frame,
// which for the bar and the dock is already blurred and tinted. The blur then
// reads its own old output, and a darker square flickers around whatever was
// hovered. So while glass is on, clipped redraws are switched off and every
// change repaints the whole screen (the video wallpaper already does that on
// every frame while it plays). `glass redraw clipped` opts out, at the price of
// those squares coming back.
//
// Everything is undone by revert(), which disable() calls.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {log, logWarn} from './constants.js';
import {RoundedBlurEffect} from './roundblur.js';

const EFFECT = 'nwl-glass';
const NO_CLIPPED_REDRAWS = Clutter.DrawDebugFlag.DISABLE_CLIPPED_REDRAWS;
// The effect goes on the box that holds the top bar, not on the bar itself:
// measured on GNOME 50, a BACKGROUND-mode blur attached to Main.panel does
// nothing, while the same effect on its container blurs as expected.
const panelHolder = () => Main.layoutManager.panelBox;
const DOCK_SCHEMA = 'org.gnome.shell.extensions.dash-to-dock';
const DOCK_CONTAINER = 'dashtodockContainer';
// The box around the dash: it slides in and out with the dock and is painted
// directly, unlike the dash (Ubuntu Dock sets offscreen_redirect ALWAYS on it,
// which is why a BACKGROUND blur inside the dash does nothing).
const DOCK_BOX = 'dashtodockBox';
// The dock's visible background, rounded when Panel mode is off.
const DOCK_BACKGROUND_CLASS = 'dash-background';
const BACKDROP = 'nwl-glass-backdrop';
const PANEL_CLASS = 'nwl-glass';
// The dock's own dark theme colour; the bar is tinted the same so the two
// read as one material.
const TINT = '56, 56, 59';

function findActor(root, test) {
    const stack = [root];
    while (stack.length > 0) {
        const actor = stack.pop();
        if (test(actor))
            return actor;
        stack.push(...actor.get_children());
    }
    return null;
}

const findDockBox = root => findActor(root, a => a.name === DOCK_BOX);

// Gives the actor the allocation of `source`, a descendant of the actor's
// parent, in the parent's coordinates. Constraints do not change preferred
// sizes, so the actor still asks its parent for nothing.
const FollowConstraint = GObject.registerClass(
class FollowConstraint extends Clutter.Constraint {
    _init(source) {
        super._init();
        this._source = source;
    }

    vfunc_update_allocation(actor, box) {
        const parent = actor.get_parent();
        let x = 0, y = 0;
        for (let a = this._source; a && a !== parent; a = a.get_parent()) {
            const b = a.get_allocation_box();
            x += b.x1;
            y += b.y1;
        }
        const b = this._source.get_allocation_box();
        box.init_rect(x, y, b.x2 - b.x1, b.y2 - b.y1);
    }
});

export class Glass {
    /** @param {Gio.Settings} settings the extension's own settings */
    constructor(settings) {
        this._settings = settings;
        this._active = false;
        this._targets = new Map();   // the top bar's holder -> {effect, destroyId}
        this._docks = new Map();     // dashtodockBox -> {backdrop, effect, laterId}
        this._signals = [];          // [object, id]
        this._idleIds = new Set();
        this._styleFile = null;      // the generated stylesheet currently loaded
        this._styleSerial = 0;
        this._dockSettings = null;
        this._ownsRedrawFlag = false;
    }

    enable() {
        this.refresh();
    }

    disable() {
        this.revert();
    }

    /** Apply the current settings: on, off, or re-tuned. */
    refresh() {
        if (this._settings.get_boolean('glass'))
            this._apply();
        else
            this.revert();
    }

    get active() {
        return this._active;
    }

    describe() {
        return {
            active: this._active,
            panel: this._targets.has(panelHolder()),
            docks: this._docks.size,
            dockTint: this._dockSettings !== null,
            fullRedraw: this._ownsRedrawFlag,
        };
    }

    // ---- apply -----------------------------------------------------------

    _config() {
        return {
            radius: this._settings.get_int('glass-radius'),
            opacity: this._settings.get_double('glass-opacity'),
            brightness: this._settings.get_double('glass-brightness'),
        };
    }

    _apply() {
        const cfg = this._config();
        if (!this._active) {
            this._active = true;
            this._connect(Main.layoutManager.uiGroup, 'child-added',
                (_g, actor) => this._onChrome(actor));
            this._connect(Main.overview, 'showing', () => this._setPanelBlur(false));
            this._connect(Main.overview, 'hiding', () => this._setPanelBlur(true));
            log('glass on');
        }

        for (const {effect} of this._targets.values())
            this._configure(effect, cfg);
        for (const {effect} of this._docks.values())
            this._configureDock(effect, cfg);

        this._attach(panelHolder());
        this._setPanelBlur(!Main.overview.visible);
        this._tintPanel(cfg);

        for (const actor of Main.layoutManager.uiGroup.get_children())
            this._onChrome(actor);

        this._tintDock(cfg);
        this._syncRedraw();
    }

    // ---- redraw ----------------------------------------------------------

    // Switch clipped redraws off while glass wants it, and only touch the flag
    // if it was not already set by someone else (a developer's own debugging).
    _syncRedraw() {
        const want = this._settings.get_boolean('glass-full-redraw');
        if (want && !this._ownsRedrawFlag) {
            const [, draw] = Clutter.get_debug_flags();
            if (draw & NO_CLIPPED_REDRAWS)
                return;
            Clutter.add_debug_flags(0, NO_CLIPPED_REDRAWS, 0);
            this._ownsRedrawFlag = true;
        } else if (!want) {
            this._releaseRedraw();
        }
    }

    _releaseRedraw() {
        if (!this._ownsRedrawFlag)
            return;
        Clutter.remove_debug_flags(0, NO_CLIPPED_REDRAWS, 0);
        this._ownsRedrawFlag = false;
    }

    _configure(effect, cfg) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        effect.set({
            mode: Shell.BlurMode.BACKGROUND,
            radius: Math.round(cfg.radius * scale),
            brightness: cfg.brightness,
        });
    }

    _configureDock(effect, cfg) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        effect.configure({
            radius: Math.round(cfg.radius * scale),
            brightness: cfg.brightness,
        });
    }

    _attach(actor) {
        if (this._targets.has(actor))
            return;
        const effect = new Shell.BlurEffect({name: EFFECT});
        this._configure(effect, this._config());
        actor.add_effect_with_name(EFFECT, effect);
        const destroyId = actor.connect('destroy', () => this._targets.delete(actor));
        this._targets.set(actor, {effect, destroyId});
    }

    _detach(actor) {
        const target = this._targets.get(actor);
        if (!target)
            return;
        this._targets.delete(actor);
        actor.disconnect(target.destroyId);
        actor.remove_effect_by_name(EFFECT);
    }

    // The overview wants a see-through bar with nothing blurred behind it. The
    // stylesheet drops the tint there by itself; only the effect needs a nudge.
    _setPanelBlur(on) {
        const target = this._targets.get(panelHolder());
        if (target)
            target.effect.enabled = on;
    }

    // Load a stylesheet that makes the bar a translucent tint instead of the
    // theme's solid black. The tint strength is the only moving part, so each
    // change writes a new file and swaps it in.
    _tintPanel(cfg) {
        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'neowallpaperlive']);
        GLib.mkdir_with_parents(dir, 0o755);
        const path = GLib.build_filenamev([dir, `glass-${++this._styleSerial}.css`]);
        GLib.file_set_contents(path, [
            `#panel.${PANEL_CLASS} { background-color: rgba(${TINT}, ${cfg.opacity}); }`,
            `#panel.${PANEL_CLASS}:overview, #panel.${PANEL_CLASS}.unlock-screen, #panel.${PANEL_CLASS}.login-screen {`,
            '  background-color: transparent; }',
            '',
        ].join('\n'));

        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
        const previous = this._styleFile;
        this._styleFile = Gio.File.new_for_path(path);
        theme.load_stylesheet(this._styleFile);
        Main.panel.add_style_class_name(PANEL_CLASS);
        if (previous) {
            theme.unload_stylesheet(previous);
            try {
                previous.delete(null);
            } catch (_e) { /* a stale file in the cache dir is harmless */ }
        }
    }

    _untintPanel() {
        Main.panel.remove_style_class_name(PANEL_CLASS);
        if (!this._styleFile)
            return;
        St.ThemeContext.get_for_stage(global.stage).get_theme().unload_stylesheet(this._styleFile);
        try {
            this._styleFile.delete(null);
        } catch (_e) { /* ignore */ }
        this._styleFile = null;
    }

    // ---- dock ------------------------------------------------------------

    _onChrome(actor) {
        if (actor.name !== DOCK_CONTAINER || !this._active)
            return;
        const box = findDockBox(actor);
        if (box && this._attachDock(box))
            return;
        // Not there yet: the dash may still be assembling itself, or this is one
        // of the empty bins the dock's theme manager adds under the same name
        // for a moment to read its colours (they are gone again by the time we
        // are idle). Look once more when idle, and only complain about a dock
        // that is still on screen.
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleIds.delete(id);
            if (!this._active || !actor.get_parent())
                return GLib.SOURCE_REMOVE;
            const late = findDockBox(actor);
            if (!late || !this._attachDock(late))
                logWarn('glass: dock has no box to blur');
            return GLib.SOURCE_REMOVE;
        });
        this._idleIds.add(id);
    }

    // Put a blurred backdrop at the bottom of the dock's box, on the dock's
    // visible background. Returns false if the dock is not built far enough.
    _attachDock(box) {
        if (this._docks.has(box))
            return true;
        const background = findActor(box, a => a.has_style_class_name?.(DOCK_BACKGROUND_CLASS));
        if (!background)
            return false;

        const backdrop = new St.Widget({name: BACKDROP});
        backdrop.add_constraint(new FollowConstraint(background));
        const effect = new RoundedBlurEffect({name: EFFECT});
        this._configureDock(effect, this._config());
        backdrop.add_effect_with_name(EFFECT, effect);
        box.insert_child_at_index(backdrop, 0);

        const entry = {backdrop, effect, laterId: 0};
        this._docks.set(box, entry);

        const syncCorners = () => {
            const node = background.peek_theme_node();
            if (node)
                effect.configure({corners: [0, 1, 2, 3].map(c => node.get_border_radius(c))});
        };
        syncCorners();
        // The backdrop is laid out before the dash, so it reads the dock's
        // background from the previous layout; when that changes (an icon
        // added, Panel mode toggled), follow it once more before the redraw.
        const laters = global.compositor.get_laters();
        background.connectObject(
            'style-changed', syncCorners,
            'notify::allocation', () => {
                if (entry.laterId)
                    return;
                entry.laterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
                    entry.laterId = 0;
                    backdrop.queue_relayout();
                    return GLib.SOURCE_REMOVE;
                });
            },
            backdrop);
        backdrop.connect('destroy', () => {
            if (entry.laterId)
                laters.remove(entry.laterId);
            entry.laterId = 0;
            if (this._docks.get(box) === entry)
                this._docks.delete(box);
        });
        return true;
    }

    _getDockSettings() {
        if (this._dockSettings)
            return this._dockSettings;
        const source = Gio.SettingsSchemaSource.get_default();
        if (!source?.lookup(DOCK_SCHEMA, true))
            return null;
        this._dockSettings = new Gio.Settings({schema_id: DOCK_SCHEMA});
        return this._dockSettings;
    }

    // Fixed translucency for the dock, remembering what it was. A backup that
    // is already stored (the shell died while glass was on) is kept, so the
    // user's real values are never overwritten with our own.
    _tintDock(cfg) {
        const dock = this._getDockSettings();
        if (!dock)
            return;
        if (!this._settings.get_string('glass-dock-backup')) {
            this._settings.set_string('glass-dock-backup', JSON.stringify({
                mode: dock.get_string('transparency-mode'),
                opacity: dock.get_double('background-opacity'),
            }));
        }
        dock.set_string('transparency-mode', 'FIXED');
        dock.set_double('background-opacity', cfg.opacity);
    }

    _restoreDock() {
        const raw = this._settings.get_string('glass-dock-backup');
        if (!raw)
            return;
        const dock = this._getDockSettings();
        try {
            const saved = JSON.parse(raw);
            if (dock) {
                dock.set_string('transparency-mode', saved.mode);
                dock.set_double('background-opacity', saved.opacity);
            }
        } catch (e) {
            logWarn(`glass: could not restore the dock settings: ${e.message}`);
        }
        this._settings.set_string('glass-dock-backup', '');
    }

    // ---- teardown --------------------------------------------------------

    _connect(obj, name, handler) {
        this._signals.push([obj, obj.connect(name, handler)]);
    }

    revert() {
        for (const id of this._idleIds)
            GLib.source_remove(id);
        this._idleIds.clear();

        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];

        for (const actor of [...this._targets.keys()])
            this._detach(actor);
        for (const {backdrop} of [...this._docks.values()])
            backdrop.destroy();
        this._docks.clear();

        this._releaseRedraw();
        this._untintPanel();
        this._restoreDock();
        this._dockSettings = null;

        if (this._active)
            log('glass off');
        this._active = false;
    }
}
