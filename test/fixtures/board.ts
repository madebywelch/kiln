import { type Backend, type Board, board, HttpError } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { MAX_JOB_LABELS } from "../../lib/jobs.ts";

/** What production's Board answers a write that would leave a message with too many labels. */
export const TOO_MANY_LABELS = `A message takes at most ${MAX_JOB_LABELS} labels.`;
/** What production's Board answers when two tasks in a batch carry the same uploaded attachment. */
export const DUPLICATE_BATCH_ATTACHMENT =
  "An attachment is posted once: two tasks of a batch can't carry the same one.";
/** What production's Board answers when an uploaded attachment is attached to a second message or task. */
export const REUSED_ATTACHMENT = "An attachment is posted once: it is already on another message.";

function counted(labels: Readonly<Record<string, string>>): number {
  return Object.keys(labels).filter((name) => !name.startsWith("board.")).length;
}

function refuseOver(labels: Readonly<Record<string, string>> | undefined): void {
  if (labels && counted(labels) > MAX_JOB_LABELS) throw new HttpError(400, "invalid_body", TOO_MANY_LABELS);
}

/**
 * An in-memory board that refuses what production's does and `local()` lets through:
 * - a message with more than MAX_JOB_LABELS labels, Board's own `board.` labels not counted (a label write's
 *   own unset makes no room for its set here, since production's doing so is unverified; docs/field-notes.md)
 * - posting the same uploaded attachment ID more than once, either across two tasks of a batch or across
 *   separate messages/tasks (docs/field-notes.md).
 */
export function testBoard(): Board {
  const backend = local({ memory: true });
  const postedAttachments = new Map<string, string>();
  let writeSeq = 0;

  const ownerFor = (kind: string, id: string | undefined) => (id ? `${kind}:${id}` : `write:${++writeSeq}`);

  const checkSingleAttachments = (ids: readonly string[] | undefined, owner: string): string[] => {
    const unique = [...new Set(ids ?? [])];
    for (const id of unique) {
      const existing = postedAttachments.get(id);
      if (existing !== undefined && existing !== owner) {
        throw new HttpError(400, "invalid_body", REUSED_ATTACHMENT);
      }
    }
    return unique;
  };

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
          const owner = ownerFor("post", input.id);
          const used = checkSingleAttachments(input.attachments, owner);
          const result = await target.post(caller, input, signal);
          for (const id of used) postedAttachments.set(id, owner);
          return result;
        };
      if (prop === "createTask")
        return async (...[caller, input, signal]: Parameters<Backend["createTask"]>) => {
          refuseOver(input.labels);
          const owner = ownerFor("task", input.id);
          const used = checkSingleAttachments(input.attachments, owner);
          const result = await target.createTask(caller, input, signal);
          for (const id of used) postedAttachments.set(id, owner);
          return result;
        };
      if (prop === "createTasks")
        return async (...[caller, input, signal]: Parameters<Backend["createTasks"]>) => {
          const owner = ownerFor("batch", input.id);
          const batchSeen = new Set<string>();
          for (const task of input.tasks) {
            refuseOver(task.labels);
            for (const id of new Set(task.attachments ?? [])) {
              if (batchSeen.has(id)) throw new HttpError(400, "invalid_body", DUPLICATE_BATCH_ATTACHMENT);
              const existing = postedAttachments.get(id);
              if (existing !== undefined && existing !== owner) {
                throw new HttpError(400, "invalid_body", REUSED_ATTACHMENT);
              }
              batchSeen.add(id);
            }
          }
          const result = await target.createTasks(caller, input, signal);
          for (const id of batchSeen) postedAttachments.set(id, owner);
          return result;
        };
      return Reflect.get(target, prop, receiver);
    },
  });
  return board({ backend: limited });
}
