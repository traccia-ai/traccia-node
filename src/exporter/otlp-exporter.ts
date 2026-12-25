import { ReadableSpan, TimedEvent } from '@opentelemetry/sdk-trace-base';
import type { Resource as ResourceType } from '@opentelemetry/resources';
import { asSdkTraffic } from '../context/sdk-traffic';
// These load with require() on purpose: the ESM build gets a real require (see tsup.config.ts),
// so both builds share the CommonJS copies of the OpenTelemetry packages.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { resourceFromAttributes } = require('@opentelemetry/resources') as typeof import('@opentelemetry/resources');
type OTLPTraceExporterClass = typeof import('@opentelemetry/exporter-trace-otlp-proto').OTLPTraceExporter;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const OTLPModule = require('@opentelemetry/exporter-trace-otlp-proto') as {
    OTLPTraceExporter?: OTLPTraceExporterClass;
    default?: OTLPTraceExporterClass & { OTLPTraceExporter?: OTLPTraceExporterClass };
};
const OTLPTraceExporter =
    OTLPModule.OTLPTraceExporter || OTLPModule.default?.OTLPTraceExporter || OTLPModule.default;

// Inline types to bypass build issue with @opentelemetry/api
enum SpanStatusCode {
    UNSET = 0,
    OK = 1,
    ERROR = 2,
}
enum SpanKind {
    INTERNAL = 0,
    SERVER = 1,
    CLIENT = 2,
    PRODUCER = 3,
    CONSUMER = 4,
}
// Unused types commented out to avoid linter warnings
// type Link = any;
// type TraceFlags = number;
// interface SpanContext { ... } 

import { InstrumentationScope } from '@opentelemetry/core';
import { ISpan, ISpanExporter, SpanStatus } from '../types';
import { resolveServiceName } from '../config/service-name';

// Hardcoded version to avoid JSON import issues
import { version as tracciaVersion } from "../../package.json";
//const tracciaVersion = '0.0.16';

type HrTime = [number, number];

export interface OtlpExporterOptions {
    endpoint?: string;
    apiKey?: string;
    timeout?: number;
    headers?: Record<string, string>;
    /** OTLP resource service.name (defaults to TRACCIA_SERVICE_NAME / OTEL_SERVICE_NAME env) */
    serviceName?: string;
    /** Additional OTLP resource attributes (tenant.id, agent.id, etc.) */
    resourceAttributes?: Record<string, unknown>;
}

export class OtlpExporter implements ISpanExporter {
    private exporter: InstanceType<OTLPTraceExporterClass>;
    private resource: ResourceType;
    private instrumentationScope: InstrumentationScope;
    private exporterConfig: { url?: string; headers: Record<string, string> };
    private timeoutMillis: number;
    private deadline?: number;

    constructor(options: OtlpExporterOptions = {}) {
        const headers = { ...(options.headers || {}) };
        if (options.apiKey) {
            headers['Authorization'] = `Bearer ${options.apiKey}`;
        }

        this.exporterConfig = { url: options.endpoint, headers };
        this.timeoutMillis = options.timeout ?? 10000; // OTel's default
        this.exporter = new OTLPTraceExporter({
            ...this.exporterConfig,
            timeoutMillis: options.timeout, // defaults to 10s in OTel
        });

        this.resource = resourceFromAttributes({
            ...(options.resourceAttributes || {}),
            'service.name':
                options.serviceName ||
                (options.resourceAttributes?.['service.name'] as string | undefined) ||
                resolveServiceName(),
            'telemetry.sdk.name': 'traccia-ts',
            'telemetry.sdk.language': 'nodejs',
            'telemetry.sdk.version': tracciaVersion,
        });

        this.instrumentationScope = {
            name: 'traccia-ts',
            version: tracciaVersion,
        };
    }

    async export(spans: ISpan[]): Promise<boolean> {
        if (spans.length === 0) {
            return true;
        }

        const readableSpans: ReadableSpan[] = spans.map((span) => this.toReadableSpan(span));

        let exporter = this.exporter;
        if (this.deadline !== undefined) {
            const remaining = this.deadline - Date.now();
            if (remaining <= 0) {
                return false;
            }
            // OTel bounds an export and its retries by the timeout it was built with, so one
            // built with the time left ends all its requests and retry timers by the deadline.
            exporter = new OTLPTraceExporter({
                ...this.exporterConfig,
                timeoutMillis: Math.min(remaining, this.timeoutMillis),
            });
        }

        // SDK traffic: outbound HTTP checks never apply to the export.
        const ok = await new Promise<boolean>((resolve) => {
            asSdkTraffic(() =>
                exporter.export(readableSpans, (result) => {
                    resolve(Number(result.code) === 0); // ExportResultCode.SUCCESS = 0
                }),
            );
        });
        if (exporter !== this.exporter) {
            await exporter.shutdown().catch(() => undefined);
        }
        return ok;
    }

    /** See ISpanExporter.setExportDeadline. */
    setExportDeadline(deadline: number): void {
        this.deadline = deadline;
    }

    async shutdown(): Promise<void> {
        await this.exporter.shutdown();
    }

    private toReadableSpan(span: ISpan): ReadableSpan {
        const startTime: HrTime = this.nsToHrTime(span.startTimeNs);
        const endTime: HrTime = span.endTimeNs ? this.nsToHrTime(span.endTimeNs) : startTime;
        const duration: HrTime = span.endTimeNs
            ? this.nsToHrTime(span.endTimeNs - span.startTimeNs)
            : [0, 0];

        // Map status
        let status: { code: SpanStatusCode; message?: string };
        switch (span.status) {
            case SpanStatus.OK:
                status = { code: SpanStatusCode.OK };
                break;
            case SpanStatus.ERROR:
                status = {
                    code: SpanStatusCode.ERROR,
                    message: span.statusDescription
                };
                break;
            default:
                status = { code: SpanStatusCode.UNSET };
        }

        // Map events
        const events: TimedEvent[] = span.events.map(e => ({
            name: e.name,
            time: this.nsToHrTime(e.timestamp), // e.timestamp is number (ns)
            attributes: e.attributes as TimedEvent['attributes'],
        }));

        const parentSpanContext = span.parentSpanId
            ? {
                traceId: span.context.traceId,
                spanId: span.parentSpanId,
                traceFlags: span.context.traceFlags ?? 1,
            }
            : undefined;

        return {
            name: span.name,
            kind: SpanKind.INTERNAL, // Traccia doesn't support SpanKind yet, default to INTERNAL
            spanContext: () => ({
                traceId: span.context.traceId,
                spanId: span.context.spanId,
                traceFlags: span.context.traceFlags,
                isRemote: false, // assuming local
            }),
            parentSpanId: span.parentSpanId,
            parentSpanContext,
            startTime,
            endTime,
            status,
            attributes: span.attributes,
            links: [], // Traccia doesn't support links yet
            events,
            duration,
            ended: true, // we assume only ended spans are exported
            resource: this.resource,
            instrumentationLibrary: this.instrumentationScope, // Backwards compatibility for some versions
            instrumentationScope: this.instrumentationScope,
            droppedAttributesCount: 0,
            droppedEventsCount: 0,
            droppedLinksCount: 0,
        } as unknown as ReadableSpan; // Force cast to avoid minor version mismatch issues
    }

    private nsToHrTime(ns: number): HrTime {
        const seconds = Math.floor(ns / 1e9);
        const nanos = Math.floor(ns % 1e9);
        return [seconds, nanos];
    }
}
