// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_converter_schemas.py, Pydantic 2.14.4 on Lumina-Layers ec3df716, results in
// tests/fixtures/converter-schemas/cases.json (run `tools/oracle/run.sh python tools/oracle/gen_converter_schemas.py`).
//
// STANDARD (level E), written before any implementation exists. There is no tolerance. A reference case passes only
// if the Web result equals the original in all of the following:
//   1. Accepted or rejected.
//   2. Accepted: every field of the validated object, with the defaults, the key order, the nested models (with
//      their own model_fields_set) and the value types. Numbers must be identical (Object.is), also after the
//      validators that change them (svg_pixels_per_mm, spacer_thick, the dynamic material settings).
//      `model_fields_set` of every model must be identical, including fields a validator assigned with
//      setattr (`spacer_thick`, and later `lut_name`/`lut_names`) and NOT those set with object.__setattr__.
//   3. Rejected: the list of errors `type`, `loc` and `msg`, in the original order and with the original length.
//      `input`, `ctx` and `url` are not compared: the 422 body of web/src/api/app.ts only has type, loc and msg.
//   4. A function (normalize_*, dynamic_material_result_from_cache): the returned value or, when the original
//      raises, the class name and the message of the exception. A ValidationError compares like 3.
//   5. A default object (list, dict, set, nested model) is new for every validation.
// A failing case is a failure of the implementation. The reference data, this standard and the cases are never
// changed to make a test pass, cases are not skipped and `it.fails` is not used.
//
// How the reference is made (and so what it says):
//   * Requests are validated like FastAPI does: `Model.model_validate(value, from_attributes=True)`. This is why a value
//     that is not an object gives `model_attributes_type` (the engine does the same, see engine_schema.test.ts)
//     and not `model_type`, which only a direct `model_validate` without from_attributes would return.
//   * Each model has a minimal valid input. Every field is probed on its own: missing (when required), null, a wrong
//     type, a string, the limits (below, on and above), NaN, Infinity, too short/too long, every enum value.
//     Fields of an equal type are probed completely only once, the others with their own limits.
//     Cases also cover each custom validator in every branch, several errors at once (their order), the validators
//     that must not run after a field error, and the validators of parent classes in subclasses.
//   * Encodings in the JSON files: {"$float": "nan"|"inf"|"-inf"}, {"$set": [...]}, {"$repeat": [item, count]} for a
//     list of one repeated item (input only), {"$model": name, "fields_set": [...], "fields": {...}} for a model.
//     A case of an accepted model has `changed`: the fields that differ from `defaults[model]`, the output of the
//     minimal input.
//   * JavaScript cannot tell 1 from 1.0, so (a) inputs never contain an integral float (the generator asserts it)
//     and (b) whether an integral number of the output is an int or a float is NOT checked. Negative zero and
//     integers beyond 2**53 are not used.
//
// What is compared now and what waits:
//   * Everything in `cases` except the classes that inherit LutSourceSelection (api/schemas/lut.py, ported by
//     lutcore, not in main yet): ConvertPreviewRequest, ConvertGenerateRequest, LargeFormatConvertGenerateRequest and
//     the ones that contain them: LargeFormatGenerateRequest, PuzzleGenerateRequest, ConvertBatchRequest.
//   * Those six are NOT passing and are reported as todo. Their own fields and validators are compared by a test-only
//     model made from the converter's own parts without the LUT fields: the expected values drop the six LUT fields
//     (source_kind, lut_name, lut_names, material_type, vendor, db_names) from the output and from fields_set. This only
//     shows that the own parts are right. `pending_lut_cases` (the LUT validator, its order against the others)
//     cannot be compared before LutSourceSelection exists.
