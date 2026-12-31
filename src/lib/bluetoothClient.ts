import { WriteSingleRegister } from './commands';
import type { DeviceCommand } from './commands';
import { findReply } from './reply';
import type { AdapterTimers, BleTransport, ClientLogger } from './transport';
import { EncryptedConnection, PassthroughConnection } from './v2/connection';
import type { Connection } from './v2/connection';

const RESPONSE_TIMEOUT_MS = 5000;
/**
 * How long to wait for the rest of a reply that has started. The notifications
 * of one reply follow each other within milliseconds, so after a second of
 * silence the rest only comes with the next request.
 */
const REPLY_GAP_MS = 1000;
const HANDSHAKE_TIMEOUT_MS = 15000;
const MAX_ATTEMPTS = 5;
const RETRY_DELAY_MS = 200;
/** MODBUS exception 5: the device accepted the request and needs time for it. */
const MODBUS_ACKNOWLEDGE = 5;

export type { AdapterTimers, BleTransport, ClientLogger } from './transport';

interface PendingCommand {
    command: DeviceCommand;
    resolve: (body: Buffer) => void;
    reject: (err: Error) => void;
    timer: ioBroker.Timeout | undefined;
}

/**
 * Talks MODBUS-over-Bluetooth to a single Bluetti device. Commands are
 * serialized: one request is on the wire at a time, matching the original
 * bluetti_mqtt client behaviour.
 *
 * The byte pipe itself comes from a {@link BleTransport}, so the same framing,
 * queue, retry and v2 handshake logic runs whether this process owns the
 * Bluetooth controller (BlueZ) or the ble-gateway adapter owns it for us.
 */
export class BluetoothClient {
    private connection?: Connection;
    private linked = false;

    /** Everything received for the current command, across all its attempts. */
    private notifyBuffer = Buffer.alloc(0);
    /** Where in {@link notifyBuffer} the bytes of the current attempt start. */
    private attemptStart = 0;
    private pending?: PendingCommand;
    private readonly queue: Array<() => void> = [];
    private busy = false;
    private closed = false;

    constructor(
        private readonly address: string,
        private readonly log: ClientLogger,
        private readonly onDisconnect: () => void,
        private readonly timers: AdapterTimers,
        private readonly transport: BleTransport,
    ) {}

    /** Advertised device name, available after connect() where the transport knows it. */
    get name(): string | undefined {
        return this.transport.name;
    }

    /** Which Bluetooth controller is in use, if the transport occupies one. */
    get controller(): string | undefined {
        return this.transport.controller;
    }

    private delayMs(ms: number): Promise<void> {
        return new Promise(resolve => {
            this.timers.setTimeout(resolve, ms);
        });
    }

    get connected(): boolean {
        return this.linked && !!this.connection && !this.closed;
    }

    async connect(): Promise<void> {
        this.closed = false;
        await this.transport.connect(() => this.handleDisconnect());
        this.linked = true;
    }

    /**
     * Start receiving notifications and, for v2 devices, run the encryption
     * handshake. Must be called after {@link connect} and before {@link perform}.
     *
     * @param encrypted
     */
    async beginSession(encrypted: boolean): Promise<void> {
        if (!this.linked) {
            throw new Error('not connected');
        }
        const writeRaw = (buffer: Buffer): Promise<void> => {
            // The gateway refuses a frame above the negotiated MTU instead of
            // fragmenting it, so say so plainly rather than time out.
            if (buffer.length > this.transport.maxWriteLength) {
                return Promise.reject(
                    new Error(
                        `frame of ${buffer.length} bytes exceeds the ${this.transport.maxWriteLength} byte limit`,
                    ),
                );
            }
            return this.transport.write(buffer);
        };
        const onPlaintext = (buffer: Buffer): void => this.handlePlaintext(buffer);
        this.connection = encrypted
            ? new EncryptedConnection(onPlaintext, writeRaw)
            : new PassthroughConnection(onPlaintext, writeRaw);

        await this.transport.startNotifications((data: Buffer) => {
            void this.connection?.onPacket(data).catch((err: Error) => this.log.debug(`packet error: ${err.message}`));
        });

        if (encrypted) {
            this.log.info('Performing encrypted handshake...');
            await Promise.race([
                this.connection.waitUntilReady(),
                this.delayMs(HANDSHAKE_TIMEOUT_MS).then(() => {
                    throw new Error('encryption handshake timed out');
                }),
            ]);
            this.log.info('Encrypted handshake complete');
        }
    }

    /**
     * Queue a command and resolve with its parsed response body. Commands are
     * serialized (one in flight at a time) and retried on timeout / checksum
     * failure, mirroring the original bluetti_mqtt client.
     *
     * @param command
     */
    perform(command: DeviceCommand): Promise<Buffer> {
        return new Promise<Buffer>((resolve, reject) => {
            if (this.closed) {
                reject(new Error('client closed'));
                return;
            }
            const task = async (): Promise<void> => {
                try {
                    resolve(await this.attemptWithRetries(command));
                } catch (err) {
                    reject(err instanceof Error ? err : new Error(String(err)));
                } finally {
                    this.settlePending();
                }
            };
            this.queue.push(task);
            this.runNext();
        });
    }

    /**
     * Write a single register. Resolves once the device accepted the value, also
     * if it did so with an "acknowledge" exception, and rejects if it refused.
     *
     * @param address
     * @param value
     */
    async writeRegister(address: number, value: number): Promise<void> {
        try {
            await this.perform(new WriteSingleRegister(address, value));
        } catch (err) {
            if (!(err instanceof ModbusError && err.acknowledged)) {
                throw err;
            }
        }
    }

    /** Run a single command, retrying transient failures up to MAX_ATTEMPTS times. */
    private async attemptWithRetries(command: DeviceCommand): Promise<Buffer> {
        let lastError: RetryError = new Error('command failed');
        this.notifyBuffer = Buffer.alloc(0);
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            if (this.closed || !this.linked) {
                throw new Error('not connected');
            }
            try {
                return await this.singleAttempt(command);
            } catch (err) {
                lastError = err as RetryError;
                if (!lastError.retryable || attempt === MAX_ATTEMPTS) {
                    throw lastError;
                }
                // The byte count tells a reply that never came from one that
                // lost a part on the way.
                this.log.debug(
                    `Command failed (${lastError.message}), attempt ${attempt}/${MAX_ATTEMPTS}: ` +
                        `${command.describe()}, received ${this.notifyBuffer.length - this.attemptStart}/` +
                        `${command.responseSize()} bytes`,
                );
                await this.delayMs(RETRY_DELAY_MS);
            }
        }
        throw lastError;
    }

    /** A single request/response round-trip. */
    private singleAttempt(command: DeviceCommand): Promise<Buffer> {
        return new Promise<Buffer>((resolve, reject) => {
            if (!this.linked || !this.connection) {
                reject(new Error('not connected'));
                return;
            }
            this.attemptStart = this.notifyBuffer.length;
            const pending: PendingCommand = { command, resolve, reject, timer: undefined };
            this.pending = pending;
            this.armTimer(RESPONSE_TIMEOUT_MS, () => this.rejectPending(retryable(new Error('response timeout'))));

            // Bluetti expects write-without-response on ff02; the connection layer
            // encrypts the frame first for v2 devices.
            this.connection.write(command.frame).catch((err: Error) => {
                if (this.pending === pending) {
                    this.rejectPending(err);
                }
            });
        });
    }

    /** (Re)start the timer of the in-flight attempt. */
    private armTimer(ms: number, onExpire: () => void): void {
        const pending = this.pending;
        if (!pending) {
            return;
        }
        if (pending.timer) {
            this.timers.clearTimeout(pending.timer);
        }
        pending.timer = this.timers.setTimeout(() => {
            if (this.pending === pending) {
                onExpire();
            }
        }, ms);
    }

    async disconnect(): Promise<void> {
        this.closed = true;
        if (this.pending) {
            this.timers.clearTimeout(this.pending.timer);
            this.pending.reject(new Error('disconnecting'));
            this.pending = undefined;
        }
        await this.transport.disconnect();
        this.linked = false;
        this.connection = undefined;
    }

    private runNext(): void {
        if (this.busy || this.closed) {
            return;
        }
        const task = this.queue.shift();
        if (!task) {
            return;
        }
        this.busy = true;
        void task();
    }

    private settlePending(): void {
        this.busy = false;
        this.runNext();
    }

    /** End the in-flight attempt: clear its timer and hand it over for settling. */
    private takePending(): PendingCommand | undefined {
        const pending = this.pending;
        if (pending) {
            this.timers.clearTimeout(pending.timer);
            this.pending = undefined;
        }
        return pending;
    }

    /** Reject the in-flight attempt, clearing its timer. */
    private rejectPending(err: Error): void {
        this.takePending()?.reject(err);
    }

    /** Resolve the in-flight attempt with a validated response frame. */
    private resolvePending(frame: Buffer): void {
        const pending = this.takePending();
        pending?.resolve(pending.command.parseResponse(frame));
    }

    /** Handle a complete (decrypted) plaintext chunk from the connection layer. */
    private handlePlaintext(data: Buffer): void {
        const pending = this.pending;
        if (!pending) {
            return;
        }

        // Garbage that some firmware emits when the connection is unhappy.
        const text = data.toString('latin1');
        if (text === 'AT+NAME?\r' || text === 'AT+ADV?\r') {
            this.rejectPending(new Error('got AT+ notification (bad connection)'));
            return;
        }

        this.notifyBuffer = Buffer.concat([this.notifyBuffer, data]);
        const cmd = pending.command;

        const reply = findReply(cmd, this.notifyBuffer.subarray(this.attemptStart));
        if (reply.state === 'complete') {
            if (reply.offset > 0) {
                this.log.debug(`Skipped ${reply.offset} stray byte(s) in front of the reply to ${cmd.describe()}`);
            }
            this.resolvePending(reply.frame);
            return;
        }
        if (reply.state === 'exception') {
            // The device rejected the request itself - don't retry.
            this.rejectPending(new ModbusError(reply.code));
            return;
        }

        // Bytes the device kept back may complete the reply to the previous
        // attempt. The reply to this one is usually still on its way, so let it
        // finish: it is the newer one, and the next request must not cut into it.
        const earlier = this.attemptStart > 0 ? findReply(cmd, this.notifyBuffer) : reply;
        if (earlier.state === 'complete') {
            this.armTimer(REPLY_GAP_MS, () => {
                this.log.debug(`Completed the reply to ${cmd.describe()} with bytes that arrived after the retry`);
                this.resolvePending(earlier.frame);
            });
        } else if (reply.state === 'corrupt') {
            this.rejectPending(retryable(new Error('checksum failed')));
        } else if (reply.state === 'partial') {
            this.armTimer(REPLY_GAP_MS, () => this.rejectPending(retryable(new Error('incomplete response'))));
        }
    }

    private handleDisconnect(): void {
        if (this.closed) {
            return;
        }
        this.log.warn(`Device ${this.address} disconnected`);
        this.linked = false;
        this.connection = undefined;
        this.rejectPending(new Error('device disconnected'));
        // The adapter reconnects with a new client. Without this, the transport
        // would keep its D-Bus connection and report the next loss once more.
        this.transport
            .disconnect()
            .catch((err: Error) => this.log.debug(`Cleaning up the lost connection failed: ${err.message}`));
        this.onDisconnect();
    }
}

interface RetryError extends Error {
    retryable?: boolean;
}

/** The device returned a MODBUS exception response for a command. */
export class ModbusError extends Error {
    constructor(readonly code: number) {
        super(`MODBUS exception ${code}`);
        this.name = 'ModbusError';
    }

    /** Whether the device took the request after all; every other code is a refusal. */
    get acknowledged(): boolean {
        return this.code === MODBUS_ACKNOWLEDGE;
    }
}

/** Tag an error as safe to retry. */
function retryable(err: Error): RetryError {
    (err as RetryError).retryable = true;
    return err;
}
