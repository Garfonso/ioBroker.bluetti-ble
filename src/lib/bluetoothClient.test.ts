import { expect } from 'chai';
import { BluetoothClient, ModbusError } from './bluetoothClient';
import { ReadHoldingRegisters } from './commands';
import { modbusCrc } from './crc';
import type { AdapterTimers, BleTransport, ClientLogger } from './transport';

/*
 * The client drives a BleTransport: it frames MODBUS commands, serializes them,
 * retries transient failures and reassembles the notifications into responses.
 * A fake transport puts all of that under test without a Bluetooth controller -
 * which is the point of the seam, because the real transports (BlueZ, and the
 * ble-gateway proxy) can only be exercised on hardware.
 */

const silentLog: ClientLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
};

/** Timers that fire when the test says so, so a timeout needs no real waiting. */
class FakeTimers implements AdapterTimers {
    private readonly pending = new Map<number, { cb: () => void; due: number }>();
    private next = 1;
    private now = 0;

    setTimeout = (cb: () => void, ms: number): ioBroker.Timeout | undefined => {
        const handle = this.next++;
        this.pending.set(handle, { cb, due: this.now + ms });
        return handle as unknown as ioBroker.Timeout;
    };

    clearTimeout = (handle: ioBroker.Timeout | undefined): void => {
        this.pending.delete(handle as unknown as number);
    };

    /** Run every callback that is due within the next `ms`, oldest first. */
    advance(ms: number): void {
        this.now += ms;
        const due = [...this.pending.entries()]
            .filter(([, t]) => t.due <= this.now)
            .sort((a, b) => a[1].due - b[1].due);
        for (const [handle, timer] of due) {
            this.pending.delete(handle);
            timer.cb();
        }
    }

    get count(): number {
        return this.pending.size;
    }
}

class FakeTransport implements BleTransport {
    name: string | undefined = 'AC3001234567890';
    controller: string | undefined = 'hci0';
    maxWriteLength = 512;

    readonly writes: Buffer[] = [];
    connectCalls = 0;
    disconnectCalls = 0;
    notifying = false;
    /** Set to make the next write fail. */
    failWrite?: Error;

    private onData?: (data: Buffer) => void;
    private onDisconnect?: () => void;

    async connect(onDisconnect: () => void): Promise<void> {
        this.connectCalls++;
        this.onDisconnect = onDisconnect;
        return Promise.resolve();
    }

    async startNotifications(onData: (data: Buffer) => void): Promise<void> {
        this.notifying = true;
        this.onData = onData;
        return Promise.resolve();
    }

    async write(data: Buffer): Promise<void> {
        if (this.failWrite) {
            const err = this.failWrite;
            this.failWrite = undefined;
            return Promise.reject(err);
        }
        this.writes.push(Buffer.from(data));
        return Promise.resolve();
    }

    async disconnect(): Promise<void> {
        this.disconnectCalls++;
        this.notifying = false;
        return Promise.resolve();
    }

    /** Push a notification, as the device would. */
    emit(data: Buffer): void {
        this.onData?.(data);
    }

    /** Drop the link behind the client's back. */
    drop(): void {
        this.onDisconnect?.();
    }
}

/** A well-formed function-3 response carrying `registers`. */
function readResponse(registers: number[]): Buffer {
    const body = Buffer.alloc(3 + registers.length * 2);
    body[0] = 1;
    body[1] = 3;
    body[2] = registers.length * 2;
    registers.forEach((value, i) => body.writeUInt16BE(value, 3 + i * 2));
    const frame = Buffer.alloc(body.length + 2);
    body.copy(frame);
    frame.writeUInt16LE(modbusCrc(body), body.length);
    return frame;
}

interface Harness {
    client: BluetoothClient;
    transport: FakeTransport;
    timers: FakeTimers;
    disconnects: number;
}

async function connected(log: ClientLogger = silentLog): Promise<Harness> {
    const transport = new FakeTransport();
    const timers = new FakeTimers();
    const state = { disconnects: 0 };
    const client = new BluetoothClient(
        'aa:bb:cc:dd:ee:ff',
        log,
        () => {
            state.disconnects++;
        },
        timers,
        transport,
    );
    await client.connect();
    await client.beginSession(false);
    return {
        client,
        transport,
        timers,
        get disconnects() {
            return state.disconnects;
        },
    };
}

/** Let the current attempt fail after `ms` and the retry delay pass. */
async function failAttempt(h: Harness, ms: number): Promise<void> {
    h.timers.advance(ms);
    await Promise.resolve();
    await Promise.resolve();
    h.timers.advance(200);
    await Promise.resolve();
    await Promise.resolve();
}

describe('BluetoothClient over a transport', () => {
    it('writes the command frame and resolves with the parsed response', async () => {
        const h = await connected();
        const cmd = new ReadHoldingRegisters(100, 2);

        const result = h.client.perform(cmd);
        // The queue hands the task to the transport on the microtask queue.
        await Promise.resolve();
        await Promise.resolve();

        expect(h.transport.writes).to.have.lengthOf(1);
        expect(h.transport.writes[0].equals(cmd.frame), 'frame written unchanged').to.equal(true);

        h.transport.emit(readResponse([0x1234, 0x5678]));
        expect((await result).toString('hex')).to.equal('12345678');
    });

    it('reassembles a response that arrives in several notifications', async () => {
        const h = await connected();
        const full = readResponse([0x1234, 0x5678]);

        const result = h.client.perform(new ReadHoldingRegisters(100, 2));
        await Promise.resolve();
        await Promise.resolve();

        h.transport.emit(full.subarray(0, 4));
        h.transport.emit(full.subarray(4));
        expect((await result).toString('hex')).to.equal('12345678');
    });

    it('retries a response timeout and succeeds on the second attempt', async () => {
        const h = await connected();

        const result = h.client.perform(new ReadHoldingRegisters(100, 1));
        await Promise.resolve();
        await Promise.resolve();
        expect(h.transport.writes).to.have.lengthOf(1);

        // Nothing comes back: the response timeout fires, then the retry delay.
        h.timers.advance(5000);
        await Promise.resolve();
        h.timers.advance(200);
        await Promise.resolve();
        await Promise.resolve();

        expect(h.transport.writes, 'command was sent again').to.have.lengthOf(2);
        h.transport.emit(readResponse([0x0007]));
        expect((await result).readUInt16BE(0)).to.equal(7);
    });

    it('logs which command timed out and how much of the reply arrived', async () => {
        const lines: string[] = [];
        const h = await connected({ ...silentLog, debug: msg => void lines.push(msg) });

        const result = h.client.perform(new ReadHoldingRegisters(3001, 61));
        await Promise.resolve();
        await Promise.resolve();
        const reply = readResponse(new Array<number>(61).fill(0));
        await failAttempt(h, 5000);
        h.transport.emit(reply.subarray(0, 20));
        await failAttempt(h, 1000);
        h.transport.emit(reply);
        await result;

        expect(lines).to.deep.equal([
            'Command failed (response timeout), attempt 1/5: read 3001+61, received 0/127 bytes',
            'Command failed (incomplete response), attempt 2/5: read 3001+61, received 20/127 bytes',
        ]);
    });

    describe('when the device holds back the last byte of a reply', () => {
        // Hardware log of an AC300, 2026-12-31: 78/79 bytes, then 80/79. The
        // missing byte is not lost, it comes in front of the next reply.
        const registers = (seed: number): number[] => Array.from({ length: 37 }, (_, i) => seed * 256 + i);
        const first = readResponse(registers(1));
        const second = readResponse(registers(2));
        const third = readResponse(registers(3));
        const payload = (frame: Buffer): string => frame.subarray(3, -2).toString('hex');

        /** A notification carries at most 20 bytes unless a larger MTU was agreed on. */
        function emitChunked(h: Harness, data: Buffer): void {
            for (let i = 0; i < data.length; i += 20) {
                h.transport.emit(data.subarray(i, i + 20));
            }
        }

        async function startRead(lines: string[] = []): Promise<{ h: Harness; result: Promise<Buffer> }> {
            const h = await connected({ ...silentLog, debug: msg => void lines.push(msg) });
            const result = h.client.perform(new ReadHoldingRegisters(91, 37));
            await Promise.resolve();
            await Promise.resolve();
            return { h, result };
        }

        for (const [name, emit] of [
            ['one notification', (h: Harness, data: Buffer): void => h.transport.emit(data)],
            ['20 byte notifications', emitChunked],
        ] as const) {
            it(`finds the next reply behind the late byte (${name})`, async () => {
                const lines: string[] = [];
                const { h, result } = await startRead(lines);

                emit(h, first.subarray(0, 78));
                await failAttempt(h, 1000);
                expect(h.transport.writes, 'retried after a second, not after five').to.have.lengthOf(2);

                emit(h, Buffer.concat([first.subarray(78), second]));
                expect((await result).toString('hex')).to.equal(payload(second));
                expect(h.timers.count, 'no timer left behind').to.equal(0);
                expect(lines).to.deep.equal([
                    'Command failed (incomplete response), attempt 1/5: read 91+37, received 78/79 bytes',
                    'Skipped 1 stray byte(s) in front of the reply to read 91+37',
                ]);
            });
        }

        it('completes the earlier reply if every reply is cut short', async () => {
            // Used to end in five "checksum failed" and a failed polling cycle:
            // one late byte plus 78 bytes are 79 bytes, but not a frame.
            const lines: string[] = [];
            const { h, result } = await startRead(lines);

            emitChunked(h, first.subarray(0, 78));
            await failAttempt(h, 1000);
            emitChunked(h, Buffer.concat([first.subarray(78), second.subarray(0, 78)]));
            h.timers.advance(1000);

            expect((await result).toString('hex')).to.equal(payload(first));
            expect(h.transport.writes, 'two attempts are enough').to.have.lengthOf(2);
            expect(lines[1]).to.equal('Completed the reply to read 91+37 with bytes that arrived after the retry');
        });

        it('waits for the reply that is still arriving before it settles for the earlier one', async () => {
            const { h, result } = await startRead();
            let settled = false;
            void result.then(() => (settled = true));

            h.transport.emit(first.subarray(0, 78));
            await failAttempt(h, 1000);
            h.transport.emit(first.subarray(78));
            h.timers.advance(900);
            h.transport.emit(second.subarray(0, 40));
            h.timers.advance(900);
            await Promise.resolve();
            await Promise.resolve();
            expect(settled, 'the next request must not cut into a running reply').to.equal(false);

            h.transport.emit(second.subarray(40));
            expect((await result).toString('hex')).to.equal(payload(second));
        });

        it('ignores a late byte in front of the reply to the next command', async () => {
            const { h, result } = await startRead();
            h.transport.emit(first);
            await result;

            const next = h.client.perform(new ReadHoldingRegisters(70, 2));
            await Promise.resolve();
            await Promise.resolve();
            h.transport.emit(Buffer.concat([third.subarray(78), readResponse([0x1234, 0x5678])]));
            expect((await next).toString('hex')).to.equal('12345678');
        });

        it('does not carry a cut reply over to the next command', async () => {
            const { h, result } = await startRead();
            for (let attempt = 1; attempt <= 5; attempt++) {
                h.transport.emit(first.subarray(0, 10));
                await failAttempt(h, 1000);
            }
            expect(await result.catch((e: Error) => e.message)).to.equal('incomplete response');

            const next = h.client.perform(new ReadHoldingRegisters(91, 37));
            await Promise.resolve();
            await Promise.resolve();
            h.transport.emit(second);
            expect((await next).toString('hex')).to.equal(payload(second));
        });
    });

    it('retries a corrupt reply at once', async () => {
        const h = await connected();
        const result = h.client.perform(new ReadHoldingRegisters(100, 1));
        await Promise.resolve();
        await Promise.resolve();

        const broken = readResponse([0x0007]);
        broken[4] ^= 0xff;
        h.transport.emit(broken);
        await failAttempt(h, 0);

        expect(h.transport.writes).to.have.lengthOf(2);
        h.transport.emit(readResponse([0x0007]));
        expect((await result).readUInt16BE(0)).to.equal(7);
    });

    it('does not retry a MODBUS exception response', async () => {
        const h = await connected();

        const result = h.client.perform(new ReadHoldingRegisters(100, 1));
        await Promise.resolve();
        await Promise.resolve();

        // addr, 0x83 = function 3 + 0x80, exception code 2 (illegal address)
        h.transport.emit(Buffer.from([1, 0x83, 2]));

        const err = await result.then(
            () => undefined,
            (e: Error) => e,
        );
        expect(err).to.be.instanceOf(ModbusError);
        expect((err as ModbusError).code).to.equal(2);
        expect(h.transport.writes, 'no retry after a device rejection').to.have.lengthOf(1);
    });

    /** Send a register write and answer it with `reply`; resolves with the error, if any. */
    async function writeAnsweredWith(reply: (h: Harness) => Buffer): Promise<Error | undefined> {
        const h = await connected();
        const result = h.client.writeRegister(3019, 10).then(
            () => undefined,
            (e: Error) => e,
        );
        await Promise.resolve();
        await Promise.resolve();
        h.transport.emit(reply(h));
        return result;
    }

    it('resolves a register write the device echoes', async () => {
        expect(await writeAnsweredWith(h => h.transport.writes[0])).to.equal(undefined);
    });

    it('takes MODBUS exception 5 (acknowledge) as an accepted write', async () => {
        // 0x86 = function 6 + 0x80
        expect(await writeAnsweredWith(() => Buffer.from([1, 0x86, 5]))).to.equal(undefined);
    });

    it('rejects a register write on every other MODBUS exception', async () => {
        for (const code of [1, 2, 3, 4, 6]) {
            const err = await writeAnsweredWith(() => Buffer.from([1, 0x86, code]));
            expect(err, `code ${code}`).to.be.instanceOf(ModbusError);
            expect((err as ModbusError).code).to.equal(code);
        }
    });

    it('refuses a frame longer than the transport accepts', async () => {
        const h = await connected();
        // A function-3 request is always 8 bytes: address, code, start, quantity,
        // CRC. The quantity sizes the response, not the request.
        h.transport.maxWriteLength = 6;

        const result = h.client.perform(new ReadHoldingRegisters(100, 4));
        await Promise.resolve();
        await Promise.resolve();

        const err = await result.then(
            () => undefined,
            (e: Error) => e,
        );
        expect(err?.message).to.match(/^frame of 8 bytes exceeds the 6 byte limit$/);
        expect(h.transport.writes, 'nothing went to the device').to.have.lengthOf(0);
    });

    it('reports a dropped link once and stops being connected', async () => {
        const h = await connected();
        expect(h.client.connected).to.equal(true);

        h.transport.drop();

        expect(h.disconnects).to.equal(1);
        expect(h.client.connected).to.equal(false);
    });

    it('closes the transport when the link drops', async () => {
        const h = await connected();
        h.transport.drop();
        expect(h.transport.disconnectCalls).to.equal(1);
    });

    it('rejects the in-flight command when the link drops', async () => {
        const h = await connected();

        const result = h.client.perform(new ReadHoldingRegisters(100, 1));
        await Promise.resolve();
        await Promise.resolve();

        h.transport.drop();

        const err = await result.then(
            () => undefined,
            (e: Error) => e,
        );
        expect(err?.message).to.equal('device disconnected');
    });

    it('serializes commands: the second waits for the first', async () => {
        const h = await connected();

        const first = h.client.perform(new ReadHoldingRegisters(100, 1));
        const second = h.client.perform(new ReadHoldingRegisters(200, 1));
        await Promise.resolve();
        await Promise.resolve();

        expect(h.transport.writes, 'only one request on the wire').to.have.lengthOf(1);

        h.transport.emit(readResponse([1]));
        await first;
        await Promise.resolve();
        await Promise.resolve();

        expect(h.transport.writes).to.have.lengthOf(2);
        h.transport.emit(readResponse([2]));
        expect((await second).readUInt16BE(0)).to.equal(2);
    });

    it('passes the transport name and controller through', async () => {
        const h = await connected();
        expect(h.client.name).to.equal('AC3001234567890');
        expect(h.client.controller).to.equal('hci0');
    });

    it('closes the transport on disconnect and clears every timer', async () => {
        const h = await connected();

        const pending = h.client.perform(new ReadHoldingRegisters(100, 1));
        await Promise.resolve();
        await Promise.resolve();

        await h.client.disconnect();

        await pending.catch(() => undefined);
        expect(h.transport.disconnectCalls).to.equal(1);
        expect(h.client.connected).to.equal(false);
        expect(h.timers.count, 'no timer left behind').to.equal(0);
    });

    it('refuses a command after disconnect', async () => {
        const h = await connected();
        await h.client.disconnect();

        const err = await h.client.perform(new ReadHoldingRegisters(100, 1)).then(
            () => undefined,
            (e: Error) => e,
        );
        expect(err?.message).to.equal('client closed');
    });
});
