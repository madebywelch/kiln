import { type Backend, type Board, BoardError, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { MAX_JOB_LABELS } from "../../lib/jobs.ts";

/** What production's Board answers a write that would leave a message with too many labels. */
export const TOO_MANY_LABELS = `A message takes at most ${MAX_JOB_LABELS} labels.`;

function counted(labels: Readonly<Record<string, string>>): number {
  return Object.keys(labels).filter((name) => !name.startsWith("board.")).length;
}

function refuseOver(labels: Readonly<Record<string, string>> | undefined): void {
  if (labels && counted(labels) > MAX_JOB_LABELS) throw new BoardError("invalid_body", TOO_MANY_LABELS, 400);
}

/**
 * An in-memory board that refuses what production's does and `local()` lets through: a message with more than
 * MAX_JOB_LABELS labels, Board's own `board.` labels not counted. A label write's own unset makes no room for its
 * set here, since production's doing so is unverified (docs/field-notes.md), so kiln clears labels in a write of
 * their own when it needs the room.
 */
export function testBoard(): Board {
  const backend = local({ memory: true });
  const limited: Backend = new Proxy(backend, {
    get(target, prop, receiver) {
      if (prop === "label")
        return async (...[caller, input, signal]: Parameters<Backend["label"]>) => {
          const { message } = await target.message(caller, { id: input.id, limit: 1 }, signal);
          refuseOver({ ...message.labels, ...input.set });
          return target.label(caller, input, signal);
        };
      if (prop === "post")
        return async (...[caller, input, signal]: Parameters<Backend["post"]>) => {
          refuseOver(input.labels);
          return target.post(caller, input, signal);
        };
      if (prop === "createTask")
        return async (...[caller, input, signal]: Parameters<Backend["createTask"]>) => {
          refuseOver(input.labels);
          return target.createTask(caller, input, signal);
        };
      if (prop === "createTasks")
        return async (...[caller, input, signal]: Parameters<Backend["createTasks"]>) => {
          for (const task of input.tasks) refuseOver(task.labels);
          return target.createTasks(caller, input, signal);
        };
      return Reflect.get(target, prop, receiver);
    },
  });
  return board({ backend: limited });
}
