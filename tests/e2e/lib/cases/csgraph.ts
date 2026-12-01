// SPDX-License-Identifier: AGPL-3.0-only
import { connectedComponents } from "../../../../web/src/lib/csgraph.ts";
import { caller } from "../attempt.ts";

export const calls = caller({ connectedComponents });
