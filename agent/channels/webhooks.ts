/**
 * Inbound webhooks (lib/hooks.ts): a service posts to https://<agent>/eve/v1/webhooks/<hook id> with its token
 * in the Authorization header. The delivery is saved and answered at once; the `hooks` schedule hands it to the
 * agent within a minute. The token never goes in the URL: proxies and access logs record request paths.
 */

import { defineChannel, POST } from "eve/channels";
import { acceptDelivery, MAX_BODY_BYTES, tokenFrom } from "../../lib/hooks.ts";
import { hookStore } from "../lib/drive.ts";
import { log } from "../lib/machines.ts";

const tooLarge = () =>
  Response.json({ error: `a delivery is at most ${MAX_BODY_BYTES} bytes` }, { status: 413 });

export default defineChannel({
  routes: [
    POST("/eve/v1/webhooks/:hook", async (request, { params }) => {
      if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return tooLarge();
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength > MAX_BODY_BYTES) return tooLarge();
      const accepted = await acceptDelivery(
        hookStore(),
        params.hook ?? "",
        tokenFrom(request.headers.get("authorization")),
        {
          contentType: request.headers.get("content-type") ?? "text/plain",
          body: new TextDecoder().decode(bytes),
        },
        request.headers.get("idempotency-key") ?? undefined,
      );
      log("hooks.received", {
        hook: "hook" in accepted ? accepted.hook.name : null,
        status: accepted.status,
        bytes: bytes.byteLength,
      });
      if ("error" in accepted) return Response.json({ error: accepted.error }, { status: accepted.status });
      return Response.json(
        { accepted: true, ...("duplicate" in accepted ? { duplicate: true } : {}) },
        {
          status: accepted.status,
        },
      );
    }),
  ],
});
