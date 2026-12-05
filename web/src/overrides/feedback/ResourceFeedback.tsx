// SPDX-License-Identifier: AGPL-3.0-only
// Replaces Lumina-Layers (Lumina Studio) frontend/src/components/ResourceFeedback.tsx @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Changes: this site has no feedback button for shared resources, so this shows nothing.
// web/vite-overrides.ts swaps this file in for the original.
import type { ResourceReference } from "@upstream-src/api/community";
import type { ResourceKind } from "@upstream-src/api/resources";

export default function ResourceFeedback(_props: { kind: ResourceKind; resource: ResourceReference }) {
  return null;
}
