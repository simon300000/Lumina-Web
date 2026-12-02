// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_five_color.py (the original api/routers/five_color.py with api/schemas/five_color.py
// on a LUT library made of tests/fixtures/five_color/library and LUTs shipped in upstream/tests/fixtures).
//
// Pass criteria, fixed before the implementation was written (level E):
// - Every case runs through the app (`handleRequest`) in the order of the reference (the router keeps an engine
//   cache and clear-cache empties it).
// - Status code and JSON body equal after JSON parsing; 422 validation bodies compared as loc, msg and type. Only
//   `/api/files/<id>` ids are masked. An exception the router does not handle is the app's 500
//   `{"detail": "Internal server error"}` on both sides (its type and text are information only).
// - Log records of api.routers.five_color: level and `event`, in order, exact.
// - generate-swatch: the exporter arguments (without the scene; output_path with the timestamp masked) and the
//   scene exact, as in five_color_combination.test.ts; the registered download is named
//   `RecipeSwatch_<n>x_<YYYYmmdd_HHMMSS>.3mf`; the preview PNG decodes to the legend pixels of the same recipes.
