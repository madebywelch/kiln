/**
 * Where a service posts to a hook: the agent's public URL (`KILN_PUBLIC_URL`, e.g. Ring0's
 * Wake-on-HTTP origin), host (`KILN_PUBLIC_HOST`), or Vercel's `VERCEL_PROJECT_PRODUCTION_URL`.
 */
export function hookUrl(
  id: string,
  host: string | undefined = process.env.KILN_PUBLIC_URL ??
    process.env.KILN_PUBLIC_HOST ??
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
): string {
  const path = `/eve/v1/webhooks/${id}`;
  const trimmed = host?.trim().replace(/\/+$/, "");
  if (!trimmed) return path;
  if (/^https?:\/\//i.test(trimmed)) return `${trimmed}${path}`;
  return `https://${trimmed}${path}`;
}
