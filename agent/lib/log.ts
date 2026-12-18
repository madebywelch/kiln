/**
 * Structured JSON logger shared across the agent's routes, schedules, and helpers.
 * Kept in its own leaf module so card helpers and machine helpers never form an import cycle.
 */

export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ event, ...fields }));
}
