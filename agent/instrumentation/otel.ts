/**
 * OpenTelemetry tracing for every turn, recording inputs and outputs for local or
 * OTLP-configured trace inspection.
 */
import { otel } from "eve/instrumentation/otel";

export default otel({
  resource: { "deployment.environment": process.env.KILN_ENV ?? "development" },
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
});
