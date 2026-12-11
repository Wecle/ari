import type { Attrs, EventName, SpanName, TelemetrySink } from '../telemetry';

export interface RecordedSpan {
  name: SpanName;
  start: Attrs;
  /** Undefined while the span is open. */
  end?: Attrs;
}

export interface RecordedEvent {
  name: EventName;
  attrs: Attrs;
}

export interface RecordingTelemetry extends TelemetrySink {
  spans: RecordedSpan[];
  events: RecordedEvent[];
  /** Spans that were opened and never ended. */
  open(): RecordedSpan[];
}

/** A TelemetrySink that keeps everything it is told, for assertions. */
export function recordingTelemetry(): RecordingTelemetry {
  const spans: RecordedSpan[] = [];
  const events: RecordedEvent[] = [];
  return {
    spans,
    events,
    open: () => spans.filter((span) => span.end === undefined),
    span(name, attrs) {
      const recorded: RecordedSpan = { name, start: attrs };
      spans.push(recorded);
      return {
        end(endAttrs = {}) {
          if (recorded.end !== undefined) throw new Error(`span ${name} ended twice`);
          recorded.end = endAttrs;
        },
      };
    },
    event(name, attrs) {
      events.push({ name, attrs });
    },
  };
}
