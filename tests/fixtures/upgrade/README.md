# Projects saved by the version before the e31d78c8 import

Saved by the production site of 768a468b in Chromium, through its interface, and opened by `tests/e2e/upgrade.spec.ts`.

- `color.lum`: a picture with one replaced colour (red → blue); its editor state has the old format (gzip JSON).
- `model_surface.lum`: a picture on a model; the old version saved only the index of the face that was clicked.

Do not make them again with a newer version. With the old site from `tools/e2e_old_site.sh`:
`LUMINA_UPDATE_UPGRADE_FIXTURES=1 pnpm test:e2e --project=chromium --workers=1 upgrade.spec.ts`.
The picture, LUT and model are synthetic files of `tests/fixtures/`. License: AGPL-3.0-only.
