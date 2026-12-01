// SPDX-License-Identifier: AGPL-3.0-only
// The functions of web/src/lib/np_math.ts, called with the arguments of web/test/lib/np_math.test.ts and
// np_math_more.test.ts. `linspaceRound` is `np.linspace(0, stop, num).round().astype(int)` of lut_board_preview.py.
import { allclose, interp, isclose, linspace, linspaceInt64, linspaceInt64Safe } from "../../../../web/src/lib/np_math.ts";
import { rint } from "../../../../web/src/lib/np_round.ts";
import { caller } from "../attempt.ts";

const linspaceRound = (stop: number, num: number) => linspace(0, stop, num).map(rint);

export const calls = caller({ linspace, linspaceInt64, linspaceInt64Safe, linspaceRound, interp, isclose, allclose });
