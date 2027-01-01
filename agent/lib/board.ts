/**
 * The agent's handle on kiln's SQLite Board server (`BOARD_URL` and `BOARD_TOKEN`).
 * Creating it does no I/O.
 */

import { board } from "@vercel/board";

export const team = board();
