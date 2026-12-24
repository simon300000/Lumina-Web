// SPDX-License-Identifier: AGPL-3.0-only
// Replaces Lumina-Layers (Lumina Studio) frontend/src/components/IssueFeedback.tsx @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Changes: this site has no problem reports, so the diagnostics download and the link to the issues are not shown.
// web/vite-overrides.ts swaps this file in for the original.

export function IssueFeedback() {
  return null;
}

export function IssueFeedbackDialog(_props: { onClose: () => void }) {
  return null;
}
