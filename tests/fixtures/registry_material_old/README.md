# Material library data of upstream ec3df716

`library.json` holds results of `tools/oracle/gen_registry_material.py` with upstream `ec3df716`, taken from
`tests/fixtures/registry_material/` before that directory was generated again with `e31d78c8`. They are the input of
`web/test/material_upgrade.test.ts`: data that users saved with the older app must still work. Do not generate it again.

- `updated_twice`: the library after one package was installed and then updated (case "rollback").
- `saved`: the library after a calibration was saved four times (case "save merge").
- `exported`: the entries of an exported ZIP file (case "export"): name, mode, compression method and content.
- `archives`: package files that the older version accepted, as base64.

All materials are synthetic. License: AGPL-3.0-only.
