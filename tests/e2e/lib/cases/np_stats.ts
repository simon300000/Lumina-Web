// SPDX-License-Identifier: AGPL-3.0-only
import * as stats from "../../../../web/src/lib/np_stats.ts";
import { caller } from "../attempt.ts";

export const calls = caller(stats);
