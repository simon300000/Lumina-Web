// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_five_color.py (the original core/five_color_combination.py and core/recipe_swatch.py),
// tests/fixtures/five_color/expected.json.gz.
//
// Pass criteria, fixed before the implementation was written:
// - Level E (exact) for: detect_color_count, find_stack_file, validate_stack_format, _parse_stack_recipe_integer,
//   the engine fields (color_count, normalized stack, base colours with Python int/float/bool kinds, colour names,
//   combinations, accepted and expected lengths, dynamic decoding), every query and match_color result (all fields,
//   delta_e as the same float64, coordinate and neighborhood), reverse_selection, rgb_to_hex,
//   format_selection_sequence and get_color_name_from_rgb over the whole value grid.
// - Loaders: success flag and returned arrays (dtype, shape, array_digest and values when recorded) exact; messages
//   exact, except `加载失败: <exception text>`, where only the prefix is compared (level N: texts of exceptions on
//   corrupt files, see agent-brief-priority.md). Errors of engine construction and match_color: same Python type
//   name and message.
// - Recipe swatch: the exporter arguments (without the scene; output_path with the timestamp masked) exact; the scene
//   (geometry names and order, float64 vertex bytes, int32 faces, distinct face colours, string/number metadata)
//   exact; the 3MF package as described by threemf_common.describe (entries, methods, times, sizes and SHA-256,
//   decoded PNG pixels, L1/L2 watermark) exact with the fixed UUIDs; the legend image mode, size and SHA-256 of the
//   raw pixels exact; status message exact (timestamp masked).
// - The legend uses ImageFont.load_default() on both sides (the reference replaced truetype("arial.ttf") by an
//   OSError; see the generator). Known difference, not tested: with Arial installed the original legend font differs.
