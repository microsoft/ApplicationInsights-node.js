// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
import assert from "assert";
import sinon from "sinon";
import nock from "nock";
import { Logger, LogRecord } from "@opentelemetry/api-logs";

import {
    AvailabilityTelemetry,
    EventTelemetry,
    ExceptionTelemetry,
    PageViewTelemetry,
    Telemetry,
    TraceTelemetry
} from "../../../src/declarations/contracts";
import { AvailabilityData, MessageData, MonitorDomain, PageViewData, TelemetryEventData, TelemetryExceptionData } from "../../../src/declarations/generated";
import { LogApi } from "../../../src/shim/logsApi";

describe("logs/API", () => {
    let sandbox: sinon.SinonSandbox;

    before(() => {
        sandbox = sinon.createSandbox();
        nock("https://dc.services.visualstudio.com")
            .post("/v2.1/track", (body: string) => true)
            .reply(200, {})
            .persist();
        nock.disableNetConnect();
    });

    afterEach(() => {
        sandbox.restore();
    });

    after(() => {
        nock.cleanAll();
        nock.enableNetConnect();
    });

    class TestLogger implements Logger {

        public logsEmited: Array<LogRecord> = [];

        emit(logRecord: LogRecord): void {
            this.logsEmited.push(logRecord);
        }

        enabled(): boolean {
            return true;
        }
    }

    describe("#manual track APIs", () => {
        it("_logToEnvelope", () => {
            let testLogger = new TestLogger();
            let logApi = new LogApi(testLogger);
            const telemetry: Telemetry = {
                properties: { "testAttribute": "testValue" }
            };
            const data: MonitorDomain = {};
            const logRecord = logApi["_telemetryToLogRecord"](
                telemetry,
                "TestData",
                data,
            ) as LogRecord;
            assert.equal(JSON.stringify(logRecord.body), JSON.stringify({}));
            assert.equal(logRecord.attributes["testAttribute"], "testValue");
            assert.equal(logRecord.attributes["_MS.baseType"], "TestData");
        });

        it("should serialize errors", () => {
            let testLogger = new TestLogger();
            let logApi = new LogApi(testLogger);
            let error = new Error("test error");
            const telemetry: Telemetry = {
                properties: { "testAttribute": "testValue", "error": error }
            };
            const data: MonitorDomain = {};
            const logRecord = logApi["_telemetryToLogRecord"](
                telemetry,
                "TestData",
                data,
            ) as LogRecord;
            assert.equal(JSON.stringify(logRecord.body), JSON.stringify({}));
            assert.equal(logRecord.attributes["testAttribute"], "testValue");
            const errorStr: string = logRecord.attributes["error"] as string;
            assert.ok(errorStr.includes("test error"));
            assert.equal(logRecord.attributes["_MS.baseType"], "TestData");
        });

        it("trackAvailability", () => {
            let testLogger = new TestLogger();
            let logApi = new LogApi(testLogger);
            const telemetry: AvailabilityTelemetry = {
                name: "TestName",
                duration: 2000, //2 seconds
                id: "testId",
                runLocation: "testRunLocation",
                message: "testMessage",
                success: false,
            };
            logApi.trackAvailability(telemetry);
            const logs = testLogger.logsEmited;
            assert.equal(logs.length, 1);
            let baseData = logs[0].body as AvailabilityData;
            assert.equal(baseData.version, 2);
            assert.equal(baseData.id, "testId");
            assert.equal(baseData.name, "TestName");
            assert.equal(baseData.duration, "00:00:02.000");
            assert.equal(baseData.success, false);
            assert.equal(baseData.runLocation, "testRunLocation");
            assert.equal(baseData.message, "testMessage");
            assert.equal(logs[0].attributes["_MS.baseType"], "AvailabilityData");
        });

        it("trackPageView", () => {
            let testLogger = new TestLogger();
            let logApi = new LogApi(testLogger);
            const telemetry: PageViewTelemetry = {
                name: "TestName",
                duration: 2000, //2 seconds
                id: "testId",
                referredUri: "testReferredUri",
                url: "testUrl",
            };
            logApi.trackPageView(telemetry);
            const logs = testLogger.logsEmited;
            assert.equal(logs.length, 1);
            let baseData = logs[0].body as PageViewData;
            assert.equal(baseData.version, 2);
            assert.equal(baseData.id, "testId");
            assert.equal(baseData.name, "TestName");
            assert.equal(baseData.duration, "00:00:02.000");
            assert.equal(baseData.referredUri, "testReferredUri");
            assert.equal(baseData.url, "testUrl");
            assert.equal(logs[0].attributes["_MS.baseType"], "PageViewData");
        });

        it("trackTrace", () => {
            let testLogger = new TestLogger();
            let logApi = new LogApi(testLogger);
            const telemetry: TraceTelemetry = {
                message: "testMessage",
                severity: "Information",
            };
            logApi.trackTrace(telemetry);
            const logs = testLogger.logsEmited;
            assert.equal(logs.length, 1);
            let baseData = logs[0].body as MessageData;
            assert.equal(baseData.version, 2);
            assert.equal(baseData.message, "testMessage");
            assert.equal(baseData.severityLevel, "Information");
            assert.equal(logs[0].attributes["_MS.baseType"], "MessageData");
        });

        it("trackException", () => {
            let testLogger = new TestLogger();
            let logApi = new LogApi(testLogger);
            const measurements: { [key: string]: number } = {};
            measurements["test"] = 123;
            const telemetry: ExceptionTelemetry = {
                exception: new Error("TestError"),
                severity: "Critical",
                measurements: measurements,
            };
            logApi.trackException(telemetry);
            const logs = testLogger.logsEmited;
            assert.equal(logs.length, 1);
            let baseData = logs[0].body as TelemetryExceptionData;
            assert.equal(baseData.version, 2);
            assert.equal(baseData.severityLevel, "Critical");
            assert.equal(baseData.exceptions[0].message, "TestError");
            assert.equal(baseData.exceptions[0].typeName, "Error");
            assert.equal(baseData.measurements["test"], 123);
            assert.equal(logs[0].attributes["_MS.baseType"], "ExceptionData");
        });

        it("preserves long stack frames and the original exception message", () => {
            const testLogger = new TestLogger();
            const logApi = new LogApi(testLogger);
            const message = "x".repeat(4096);
            const exception = new Error(message);
            const longPath = `file:///app/${"generated/".repeat(300)}app.js`;
            const windowsPath = "C:\\Program Files\\app\\main.js";
            exception.stack = [
                `Error: ${message}`,
                `    at async start (${longPath}:10:2)`,
                "async finish(result)@https://example.test:8443/app.js:20:4",
                `    at ${windowsPath}:30:6`,
            ].join("\n");

            logApi.trackException({ exception });

            assert.strictEqual(testLogger.logsEmited.length, 1);
            const [details] = (testLogger.logsEmited[0].body as TelemetryExceptionData).exceptions;
            assert.strictEqual(details.message, message);
            assert.strictEqual(details.hasFullStack, true);
            assert.strictEqual(details.parsedStack.length, 3);
            assert.deepStrictEqual(
                details.parsedStack.map(({ level, method, fileName, line }) => [
                    level,
                    method,
                    fileName,
                    line,
                ]),
                [
                    [0, "async start", longPath, 10],
                    [1, "async finish(result)", "https://example.test:8443/app.js", 20],
                    [2, "<no_method>", windowsPath, 30],
                ]
            );
        });

        it("trackEvent", () => {
            let testLogger = new TestLogger();
            let logApi = new LogApi(testLogger);
            const measurements: { [key: string]: number } = {};
            measurements["test"] = 123;
            const telemetry: EventTelemetry = {
                name: "TestName",
                measurements: measurements,
            };
            logApi.trackEvent(telemetry);
            const logs = testLogger.logsEmited;
            assert.equal(logs.length, 1);
            let baseData = logs[0].body as TelemetryEventData;
            assert.equal(baseData.version, 2);
            assert.equal(baseData.name, "TestName");
            assert.equal(baseData.measurements["test"], 123);
            assert.equal(logs[0].attributes["_MS.baseType"], "EventData");
        });
    });
});
