// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
import { NotImplementedError } from "../../engine/errors";

/**
 * A part of the pipeline that is not ported yet. Upstream has no such error. It is a NotImplementedError
 * (a RuntimeError, as in Python), so it crosses the Worker boundary as NotImplementedError, the routes
 * answer with upstream's text for a failed request, and the coordinator records it as "[Sxx] ..." like
 * other handled errors. It is not registered on its own.
 */
export class NotPortedError extends NotImplementedError {}
