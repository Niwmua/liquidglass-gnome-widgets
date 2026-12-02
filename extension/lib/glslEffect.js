// Compatibility layer for fragment-shader effects.
//
// GNOME Shell 48-50 ship Shell.GLSLEffect. GNOME Shell 51 removed it; its
// replacement is Clutter.ShaderEffect, which takes the snippet from the
// vfunc_get_static_snippet() vfunc and sets uniforms by name. The new vfunc
// does not exist before 51 (overriding it throws while the class is being
// registered), so each shell gets its own class and the rest of the
// extension only sees one interface:
//
//   const Effect = makeGLSLEffect({typeName, prefix, uniforms, declarations, code});
//   const effect = new Effect();
//   effect.setUniform('size', [w, h]);   // floats, 1 to 4 values
//
// `code` replaces the fragment stage (Cogl "replace" snippet), exactly as
// add_glsl_snippet(FRAGMENT, declarations, code, true) did before.
//
// Uniform values are limited to 4 floats (a vec4); ClutterShaderEffect does
// not store more per uniform.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

export function makeGLSLEffect({typeName, prefix, uniforms, declarations, code}) {
    // Shell.GLSLEffect is undefined (not an error) on GNOME Shell 51+.
    if (Shell.GLSLEffect) {
        return GObject.registerClass({GTypeName: `Gjs_${typeName}`},
        class extends Shell.GLSLEffect {
            _init() {
                super._init();
                this._locations = {};
                for (const name of uniforms)
                    this._locations[name] = this.get_uniform_location(`${prefix}${name}`);
            }

            vfunc_build_pipeline() {
                this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, declarations, code, true);
            }

            setUniform(name, values) {
                this.set_uniform_float(this._locations[name], values.length, values);
            }
        });
    }

    return GObject.registerClass({GTypeName: `Gjs_${typeName}`},
    class extends Clutter.ShaderEffect {
        vfunc_get_static_snippet() {
            const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, declarations, null);
            snippet.set_replace(code);
            return snippet;
        }

        setUniform(name, values) {
            this.set_uniform_float(`${prefix}${name}`, values.length, values);
        }
    });
}
