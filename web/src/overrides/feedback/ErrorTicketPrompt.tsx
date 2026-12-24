// SPDX-License-Identifier: AGPL-3.0-only
// Replaces Lumina-Layers (Lumina Studio) frontend/src/components/ErrorTicketPrompt.tsx @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Changes: this site does not offer to send a problem report after an error, so this shows nothing.
// web/vite-overrides.ts swaps this file in for the original.
import type { ErrorTicketPromptInfo } from "@upstream-src/stores/errorTicketPromptStore";

export function ErrorTicketPrompt(_props: {
  info: ErrorTicketPromptInfo | null;
  localOnly?: boolean;
  onReport: () => void;
  onDismiss: () => void;
  onSuppress: () => void;
}) {
  return null;
}
