import { defineTool } from "eve/tools";
import { z } from "zod";
import { listHooks } from "../../lib/hooks.ts";
import { hookStore } from "../lib/drive.ts";
import { hookUrl } from "../lib/hook-url.ts";

export default defineTool({
  description:
    "List the inbound webhooks: where each posts, who it runs as, its instructions, and whether it's off.",
  inputSchema: z.object({}),
  label: { start: () => "List webhooks" },
  async execute() {
    const hooks = await listHooks(hookStore());
    return {
      hooks: hooks.map((hook) => ({
        name: hook.name,
        url: hookUrl(hook.id),
        posts: hook.threadTs ? `thread ${hook.threadTs} in <#${hook.channelId}>` : `<#${hook.channelId}>`,
        runsAs: hook.runsAs.userId ? `<@${hook.runsAs.userId}>` : hook.runsAs.principalId,
        instructions: hook.instructions,
        perDay: hook.perDay,
        ...(hook.disabled ? { off: hook.disabled } : {}),
      })),
    };
  },
});
