// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license. See LICENSE file in the project root for details.
import { logs } from "@opentelemetry/api-logs";
import { LogApi } from "../shim/logsApi";
import { LoggerProvider } from "@opentelemetry/sdk-logs";

type ExceptionHandle = "uncaughtExceptionMonitor" | "uncaughtException" | "unhandledRejection";
const UNCAUGHT_EXCEPTION_HANDLER_NAME: ExceptionHandle = "uncaughtException";
const UNHANDLED_REJECTION_HANDLER_NAME: ExceptionHandle = "unhandledRejection";
const FALLBACK_ERROR_MESSAGE =
    "A promise was rejected without providing an error. Application Insights generated this error stack for you.";

// Token-bucket rate limit for exception telemetry to prevent a misbehaving
// workload from becoming a request-rate amplifier against the ingestion
// endpoint. When the bucket is exhausted, exceptions are dropped and a single
// summary record is emitted describing how many were suppressed.
const EXCEPTION_RATE_LIMIT_CAPACITY = 50; // max exceptions tracked per window
const EXCEPTION_RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute refill window

export class AutoCollectExceptions {
    private _exceptionListenerHandle?: (error: Error | undefined) => void;
    private _rejectionListenerHandle?: (error: Error | undefined) => void;
    private _client: LogApi;
    private _tokens: number = EXCEPTION_RATE_LIMIT_CAPACITY;
    private _lastRefillTime: number = Date.now();
    private _suppressedCount = 0;

    constructor(client: LogApi) {
        this._client = client;
        this._exceptionListenerHandle = this._handleException.bind(
            this,
            true,
            UNCAUGHT_EXCEPTION_HANDLER_NAME
        );
        this._rejectionListenerHandle = this._handleException.bind(
            this,
            false,
            UNHANDLED_REJECTION_HANDLER_NAME
        ); // never rethrows
        (<any>process).on(
            UNCAUGHT_EXCEPTION_HANDLER_NAME,
            this._exceptionListenerHandle
        );
        (<any>process).on(
            UNHANDLED_REJECTION_HANDLER_NAME,
            this._rejectionListenerHandle
        );
    }

    public shutdown() {
        if (this._exceptionListenerHandle) {
            if (this._exceptionListenerHandle) {
                process.removeListener(
                    UNCAUGHT_EXCEPTION_HANDLER_NAME,
                    this._exceptionListenerHandle
                );
            }
            if (this._rejectionListenerHandle) {
                process.removeListener(
                    UNHANDLED_REJECTION_HANDLER_NAME,
                    this._rejectionListenerHandle
                );
            }
        }
        this._exceptionListenerHandle = undefined;
        this._rejectionListenerHandle = undefined;
        delete this._exceptionListenerHandle;
        delete this._rejectionListenerHandle;
    }

    /**
     * Refill the token bucket if at least one full window has elapsed since
     * the last refill. If the bucket was previously exhausted, emit a single
     * summary describing how many exceptions were suppressed.
     */
    private _refillTokens(): void {
        const now = Date.now();
        if (now - this._lastRefillTime >= EXCEPTION_RATE_LIMIT_WINDOW_MS) {
            this._lastRefillTime = now;
            this._tokens = EXCEPTION_RATE_LIMIT_CAPACITY;
            if (this._suppressedCount > 0 && this._client) {
                const suppressed = this._suppressedCount;
                this._suppressedCount = 0;
                try {
                    this._client.trackException({
                        exception: new Error(
                            `Application Insights suppressed ${suppressed} exception telemetry record(s) in the last ${EXCEPTION_RATE_LIMIT_WINDOW_MS / 1000}s due to client-side rate limiting.`
                        ),
                    });
                } catch {
                    // best-effort; do not let summary emission throw from the handler
                }
            }
        }
    }

    private _handleException(
        reThrow: boolean,
        name: ExceptionHandle,
        error: Error | undefined = new Error(FALLBACK_ERROR_MESSAGE)
    ) {
        if (this._client) {
            this._refillTokens();
            const isTerminal =
                reThrow && !!name && process.listeners(name as any).length === 1;

            // Always record the terminal/fatal exception, bypassing the rate
            // limit — by definition it can only occur once per process.
            if (isTerminal || this._tokens > 0) {
                if (!isTerminal) {
                    this._tokens--;
                }
                this._client.trackException({ exception: error });
            } else {
                this._suppressedCount++;
            }

            // Only force a flush on the terminal path where the process is
            // about to exit. Under normal operation, let the
            // BatchLogRecordProcessor batch exception records to avoid
            // amplifying request rate against the ingestion endpoint.
            if (isTerminal) {
                try {
                    (logs.getLoggerProvider() as LoggerProvider).forceFlush().then(() => {
                        // eslint-disable-next-line no-console
                        console.error(error);
                        // eslint-disable-next-line no-process-exit
                        process.exit(1);
                    }, () => {
                        // eslint-disable-next-line no-console
                        console.error(error);
                        // eslint-disable-next-line no-process-exit
                        process.exit(1);
                    });
                } catch (flushError) {
                    console.error(`Could not get the loggerProvider upon handling a tracked exception: ${flushError}`);
                    // eslint-disable-next-line no-console
                    console.error(error);
                    // eslint-disable-next-line no-process-exit
                    process.exit(1);
                }
            }
        } else {
            // eslint-disable-next-line no-console
            console.error(error);
            process.exit(1);
        }
    }
}


const v8FramePrefix = /^\s+at/;
const stackFrameSeparator = /[@\s]/;
const exceptionParsedStackThreshold = 32 * 1024;
type StackFrameLocation = { method: string; fileName: string; line: number };

function isDigit(code: number): boolean {
    return code >= 48 && code <= 57;
}

function findNumberSeparator(frame: string, end: number): number {
    let start = end;
    while (start > 0 && isDigit(frame.charCodeAt(start - 1))) {
        start--;
    }
    return start < end && frame[start - 1] === ":" ? start - 1 : -1;
}

function parseStackFrame(frame: string): StackFrameLocation | undefined {
    // Read the two numeric fields from the end without retrying earlier separators.
    const end = frame.endsWith(")") ? frame.length - 1 : frame.length;
    const column = findNumberSeparator(frame, end);
    if (column < 0) {
        return;
    }
    const line = findNumberSeparator(frame, column);
    if (line < 0) {
        return;
    }

    const methodStart = v8FramePrefix.exec(frame)?.[0].length ?? 0;
    if (methodStart >= line) {
        return;
    }

    const beforeLocation = frame.substring(methodStart, line);
    const paren = beforeLocation.lastIndexOf("(");
    let fileStart = paren + 1;
    let separator: number;
    if (paren > 0 && beforeLocation[paren - 1].trim() === "") {
        separator = paren - 1;
    } else {
        const offset = beforeLocation.substring(fileStart).search(stackFrameSeparator);
        if (offset === -1) {
            return;
        }
        separator = fileStart + offset;
        fileStart = separator + 1;
    }

    if (fileStart >= beforeLocation.length) {
        return;
    }
    return {
        method: beforeLocation.substring(0, separator),
        fileName: beforeLocation.substring(fileStart),
        line: parseInt(frame.substring(line + 1, column), 10),
    };
}

export class _StackFrame {
    public sizeInBytes = 0;
    public level: number;
    public method: string;
    public assembly: string;
    public fileName: string;
    public line: number;

    private _baseSize = 58; //'{"method":"","level":,"assembly":"","fileName":"","line":}'.length

    constructor(frame: string, level: number, location = parseStackFrame(frame)) {
        this.level = level;
        this.method = location?.method.trim() || "<no_method>";
        this.assembly = frame.trim();
        if (location) {
            this.fileName = location.fileName.trim() || "<no_filename>";
            this.line = location.line || 0;
        }

        this.sizeInBytes += this.method.length;
        this.sizeInBytes += this.fileName.length;
        this.sizeInBytes += this.assembly.length;

        // todo: these might need to be removed depending on how the back-end settles on their size calculation
        this.sizeInBytes += this._baseSize;
        this.sizeInBytes += this.level.toString().length;
        this.sizeInBytes += this.line.toString().length;
    }
}

export function parseStack(stack: any): _StackFrame[] {
    let parsedStack: _StackFrame[] = undefined;
    if (typeof stack === "string") {
        const frames = stack.split("\n");
        parsedStack = [];
        let totalSizeInBytes = 0;
        for (const frame of frames) {
            const location = parseStackFrame(frame);
            if (!location) {
                continue;
            }
            const parsedFrame = new _StackFrame(frame, parsedStack.length, location);
            // A frame larger than the entire telemetry budget cannot be retained.
            if (parsedFrame.sizeInBytes > exceptionParsedStackThreshold) {
                continue;
            }
            totalSizeInBytes += parsedFrame.sizeInBytes;
            parsedStack.push(parsedFrame);
        }

        // DP Constraint - exception parsed stack must be < 32KB
        // remove frames from the middle to meet the threshold
        if (totalSizeInBytes > exceptionParsedStackThreshold) {
            let left = 0;
            let right = parsedStack.length - 1;
            let size = 0;
            let acceptedLeft = left;
            let acceptedRight = right;

            while (left < right) {
                // check size
                const lSize = parsedStack[left].sizeInBytes;
                const rSize = parsedStack[right].sizeInBytes;
                size += lSize + rSize;

                if (size > exceptionParsedStackThreshold) {
                    // remove extra frames from the middle
                    const howMany = acceptedRight - acceptedLeft + 1;
                    parsedStack.splice(acceptedLeft, howMany);
                    break;
                }

                // update pointers
                acceptedLeft = left;
                acceptedRight = right;

                left++;
                right--;
            }
        }
    }

    return parsedStack;
}
