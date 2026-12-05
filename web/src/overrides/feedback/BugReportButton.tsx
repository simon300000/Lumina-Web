// SPDX-License-Identifier: AGPL-3.0-only
// Replaces Lumina-Layers (Lumina Studio) frontend/src/components/BugReportButton.tsx @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Changes: the header menu has no "Report a problem" item on this site, so this shows nothing.
// web/vite-overrides.ts swaps this file in for the original.

export function BugReportButton(_props: { onClick: () => void }) {
  return null;
}
