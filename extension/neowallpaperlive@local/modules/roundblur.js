// A background blur that follows rounded corners, for the dock.
//
// Shell.BlurEffect in BACKGROUND mode always fills its actor's whole box with
// the blurred, darkened background. The floating dock (Panel mode off) is a
// rounded pill, so a rectangular blur shows as a darker frame in the pill's
// margin and as wedges outside its corners. This effect does the same job with
// the same Clutter building blocks the shell uses -- copy what is behind the
// actor out of the frame buffer, blur it with a Clutter.BlurNode -- and paints
// the result through a rounded-rectangle mask.
//
// Same parameters as Shell.BlurEffect: `radius` is the blur sigma in physical
// pixels and `brightness` darkens the result; textures are downscaled the same
// way for large radii. Measured on GNOME 50, the same radius gives the same
// blur as the shell's effect.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';

// Shell.BlurEffect's downscale rule: halve the texture until the blur is small
// enough, but never below this size.
const MAX_SIGMA = 6;
const MIN_DOWNSCALE_SIZE = 256;

// Signed distance to a rounded rectangle, one radius per corner, anti-aliased
// over one pixel. Corners go top-left, top-right, bottom-right, bottom-left,
// like St.Corner.
const MASK_DECL = `
uniform vec2 nwl_size;
uniform vec4 nwl_corners;
uniform float nwl_brightness;
uniform float nwl_opacity;
`;
const MASK_CODE = `
  vec2 half_size = nwl_size * 0.5;
  vec2 c = cogl_tex_coord0_in.st * nwl_size - half_size;
  float r = c.x < 0.0 ? (c.y < 0.0 ? nwl_corners.x : nwl_corners.w)
                      : (c.y < 0.0 ? nwl_corners.y : nwl_corners.z);
  r = min(r, min(half_size.x, half_size.y));
  vec2 q = abs(c) - (half_size - vec2(r));
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  cogl_color_out.rgb *= nwl_brightness;
  cogl_color_out *= clamp(0.5 - d, 0.0, 1.0) * nwl_opacity;
`;

export const RoundedBlurEffect = GObject.registerClass(
class RoundedBlurEffect extends Clutter.Effect {
    _init(params = {}) {
        super._init({name: params.name ?? null});
        this._radius = params.radius ?? 0;
        this._brightness = params.brightness ?? 1;
        this._corners = [0, 0, 0, 0];
        this._buffers = new Map();   // 'background' | 'mask' -> {width, height, framebuffer, pipeline}
    }

    get radius() {
        return this._radius;
    }

    get brightness() {
        return this._brightness;
    }

    /** @param {{radius?: number, brightness?: number, corners?: number[]}} params */
    configure(params) {
        if (params.radius !== undefined)
            this._radius = params.radius;
        if (params.brightness !== undefined)
            this._brightness = params.brightness;
        if (params.corners !== undefined)
            this._corners = params.corners;
        this.queue_repaint();
    }

    _buffer(key, width, height, withMask) {
        const cached = this._buffers.get(key);
        if (cached && cached.width === width && cached.height === height)
            return cached;
        const ctx = global.stage.context.get_backend().get_cogl_context();
        const texture = Cogl.Texture2D.new_with_size(ctx, width, height);
        const framebuffer = texture ? Cogl.Offscreen.new_with_texture(texture) : null;
        if (!framebuffer)
            return null;
        framebuffer.orthographic(0, 0, width, height, 0, 1);
        const pipeline = Cogl.Pipeline.new(ctx);
        pipeline.set_layer_texture(0, texture);
        pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        if (withMask)
            pipeline.add_snippet(Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, MASK_DECL, MASK_CODE));
        const buffer = {width, height, framebuffer, pipeline};
        this._buffers.set(key, buffer);
        return buffer;
    }

    // Where the actor is in the frame buffer being painted, in that buffer's
    // pixels, clamped to the buffer. Null when nothing of it is on this buffer.
    _sourceRect(actor, framebuffer) {
        let x0 = 0, y0 = 0, scale = 1;
        const view = global.stage.peek_stage_views().find(v => v.get_framebuffer() === framebuffer);
        if (view) {
            const layout = new Mtk.Rectangle();
            view.get_layout(layout);
            x0 = layout.x;
            y0 = layout.y;
            scale = view.get_scale();
        }
        const extents = actor.get_transformed_extents();
        const x = Math.round((extents.get_x() - x0) * scale);
        const y = Math.round((extents.get_y() - y0) * scale);
        const width = Math.round(extents.get_width() * scale);
        const height = Math.round(extents.get_height() * scale);
        const x1 = Math.max(0, x), y1 = Math.max(0, y);
        const x2 = Math.min(framebuffer.get_width(), x + width);
        const y2 = Math.min(framebuffer.get_height(), y + height);
        if (width <= 0 || height <= 0 || x2 <= x1 || y2 <= y1)
            return null;
        // dx/dy: where the visible part starts inside the full-size copy.
        return {x: x1, y: y1, dx: x1 - x, dy: y1 - y, width, height, copyWidth: x2 - x1, copyHeight: y2 - y1};
    }

    vfunc_paint_node(node, paintContext, _flags) {
        const actor = this.get_actor();
        const opacity = actor.get_paint_opacity();
        const framebuffer = paintContext.get_framebuffer();
        const src = this._radius > 0 && opacity > 0 ? this._sourceRect(actor, framebuffer) : null;
        if (src)
            this._paintBlur(node, actor, framebuffer, src, opacity);
        node.add_child(Clutter.ActorNode.new(actor, -1));
    }

    _paintBlur(node, actor, framebuffer, src, opacity) {
        let downscale = 1;
        while (this._radius / downscale > MAX_SIGMA &&
               src.width / downscale > MIN_DOWNSCALE_SIZE &&
               src.height / downscale > MIN_DOWNSCALE_SIZE)
            downscale *= 2;
        const width = Math.max(1, Math.floor(src.width / downscale));
        const height = Math.max(1, Math.floor(src.height / downscale));

        const background = this._buffer('background', src.width, src.height, false);
        const mask = this._buffer('mask', width, height, true);
        if (!background || !mask)
            return;

        const [actorWidth, actorHeight] = actor.get_size();
        const p = mask.pipeline;
        p.set_uniform_float(p.get_uniform_location('nwl_size'), 2, 1, [actorWidth, actorHeight]);
        p.set_uniform_float(p.get_uniform_location('nwl_corners'), 4, 1, this._corners);
        p.set_uniform_1f(p.get_uniform_location('nwl_brightness'), this._brightness);
        p.set_uniform_1f(p.get_uniform_location('nwl_opacity'), opacity / 255);

        // mask (rounded, darkened, onto the actor) <- blur <- downscale <- copy of what is behind
        const maskNode = Clutter.LayerNode.new_to_framebuffer(mask.framebuffer, mask.pipeline);
        node.add_child(maskNode);
        maskNode.add_rectangle(Clutter.ActorBox.new(0, 0, actorWidth, actorHeight));

        const blurNode = Clutter.BlurNode.new(width, height, this._radius / downscale);
        maskNode.add_child(blurNode);
        blurNode.add_rectangle(Clutter.ActorBox.new(0, 0, width, height));

        const backgroundNode = Clutter.LayerNode.new_to_framebuffer(background.framebuffer, background.pipeline);
        blurNode.add_child(backgroundNode);
        backgroundNode.add_rectangle(Clutter.ActorBox.new(0, 0, width, height));

        const blitNode = Clutter.BlitNode.new(framebuffer);
        backgroundNode.add_child(blitNode);
        blitNode.add_blit_rectangle(src.x, src.y, src.dx, src.dy, src.copyWidth, src.copyHeight);
    }
});
