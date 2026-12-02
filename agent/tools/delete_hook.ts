import { defineTool } from "eve/tools";
import { z } from "zod";
import { deleteHook, HOOK_NAME } from "../../lib/hooks.ts";
import { hookStore } from "../lib/drive.ts";

export default defineTool({
  description:
    "Delete an inbound webhook. Its URL stops working at once, and anything it received but hasn't handed over yet is dropped.",
  inputSchema: z.object({ name: z.string().regex(HOOK_NAME).describe("The hook's name, from list_hooks.") }),
  label: { start: ({ name }) => `Delete webhook ${name}` },
  async execute({ name }) {
    const hook = await deleteHook(hookStore(), name);
    return { deleted: hook.name };
  },
});
