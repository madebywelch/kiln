/** Where a service posts to a hook: the agent's production host, which Vercel names in its environment. */
export function hookUrl(
  id: string,
  host: string | undefined = process.env.VERCEL_PROJECT_PRODUCTION_URL,
): string {
  const path = `/eve/v1/webhooks/${id}`;
  return host ? `https://${host}${path}` : path;
}
