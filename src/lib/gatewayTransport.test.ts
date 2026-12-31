import { expect } from 'chai';
import type { BleGatewayClient, BleGatewayFilter, BleGatewayPacket } from './ble-gateway-client';
import { GatewayTransport } from './gatewayTransport';
import { resolveController } from './transport';
import type { AdapterTimers, ClientLogger } from './transport';

/*
 * The gateway transport is the half of the BLE link that cannot be exercised on
 * hardware here: it needs a running ble-gateway instance plus a device. A fake
 * gateway pins the parts that are ours - the order of name resolution and
 * connect, the MTU arithmetic, the characteristic check and the disconnect
 * paths.
 */

const silentLog: ClientLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
};

/** Timers that fire when the test says so, so the name timeout needs no waiting. */
class FakeTimers implements AdapterTimers {
    private readonly pending = new Map<number, () => void>();
    private next = 1;

    setTimeout = (cb: () => void): ioBroker.Timeout | undefined => {
        const handle = this.next++;
        this.pending.set(handle, cb);
        return handle as unknown as ioBroker.Timeout;
    };

    clearTimeout = (handle: ioBroker.Timeout | undefined): void => {
        this.pending.delete(handle as unknown as number);
    };

    /** Fire every timer that is still armed. */
    fire(): void {
        const due = [...this.pending.values()];
        this.pending.clear();
        for (const cb of due) {
            cb();
        }
    }

    get count(): number {
        return this.pending.size;
    }
}

const BLUETTI_CHARS = [
    { serviceUuid: 'ff00', uuid: 'ff01', properties: ['notify'] },
    { serviceUuid: 'ff00', uuid: 'ff02', properties: ['writeWithoutResponse'] },
];

interface WriteRecord {
    characteristic: string;
    data: Buffer;
    withoutResponse: boolean;
}

/** Stands in for a BleGattConnection handed out by the gateway. */
class FakeConnection {
    public readonly writes: WriteRecord[] = [];
    public readonly subscribed: string[] = [];
    public disconnectCalls = 0;
    public readonly radio = 'local';

    private readonly handlers: ((reason: string) => void)[] = [];
    private notify?: (data: Buffer) => void;

    public constructor(
        public readonly mtu: number,
        public readonly characteristics: typeof BLUETTI_CHARS,
    ) {}

    findCharacteristic(uuid: string): (typeof BLUETTI_CHARS)[number] | undefined {
        return this.characteristics.find(c => c.uuid === uuid);
    }

    async subscribe(characteristic: string, onData: (data: Buffer) => void): Promise<void> {
        this.subscribed.push(characteristic);
        this.notify = onData;
        return Promise.resolve();
    }

    async write(characteristic: string, data: Buffer, withoutResponse = false): Promise<void> {
        this.writes.push({ characteristic, data, withoutResponse });
        return Promise.resolve();
    }

    onDisconnect(cb: (reason: string) => void): void {
        this.handlers.push(cb);
    }

    async disconnect(): Promise<void> {
        this.disconnectCalls++;
        return Promise.resolve();
    }

    /** Pretend the gateway reported the link as lost. */
    dropLink(reason: string): void {
        for (const cb of this.handlers) {
            cb(reason);
        }
    }

    /** Pretend a notification of ff01 arrived. */
    emit(data: Buffer): void {
        this.notify?.(data);
    }
}

/** Stands in for the vendored BleGatewayClient. */
class FakeGateway {
    public readonly calls: string[] = [];
    public readonly filters: BleGatewayFilter[] = [];
    public readonly unsubscribed: string[] = [];
    public conn = new FakeConnection(256, BLUETTI_CHARS);
    /** Set to make gattConnect fail, e.g. because the gateway is not running. */
    public connectError?: Error;

    private onPacket?: (packet: BleGatewayPacket) => void;

    async subscribe(
        _subscriptionId: string,
        filter: BleGatewayFilter,
        onPacket: (packet: BleGatewayPacket) => void,
    ): Promise<void> {
        this.calls.push('subscribe');
        this.filters.push(filter);
        this.onPacket = onPacket;
        return Promise.resolve();
    }

    async unsubscribe(subscriptionId?: string): Promise<void> {
        this.calls.push('unsubscribe');
        this.unsubscribed.push(subscriptionId ?? '*');
        return Promise.resolve();
    }

    async gattConnect(): Promise<FakeConnection> {
        this.calls.push('gattConnect');
        if (this.connectError) {
            throw this.connectError;
        }
        return Promise.resolve(this.conn);
    }

    /** Pretend the device advertised. */
    advertise(localName?: string): void {
        this.onPacket?.({
            subscriptionId: 'x',
            address: 'aa:bb:cc:dd:ee:ff',
            addressType: 'public',
            rssi: -60,
            ts: 0,
            localName,
        });
    }

    get asClient(): BleGatewayClient {
        return this as unknown as BleGatewayClient;
    }
}

const MAC = 'AA:BB:CC:DD:EE:FF';

/**
 * Connect with an advertisement answering the name lookup. The transport awaits
 * the advertisement before it calls gattConnect, so the packet has to be fed in
 * while connect() is still pending.
 */
async function connectWithName(
    transport: GatewayTransport,
    gateway: FakeGateway,
    localName: string | undefined,
    onDisconnect: () => void = () => undefined,
): Promise<void> {
    const connecting = transport.connect(onDisconnect);
    await Promise.resolve();
    gateway.advertise(localName);
    await connecting;
}

describe('GatewayTransport', () => {
    let gateway: FakeGateway;
    let timers: FakeTimers;
    let transport: GatewayTransport;

    beforeEach(() => {
        gateway = new FakeGateway();
        timers = new FakeTimers();
        transport = new GatewayTransport(MAC, silentLog, gateway.asClient, timers);
    });

    it('resolves the advertised name before it opens the link', async () => {
        await connectWithName(transport, gateway, 'AC3001234567890');

        expect(transport.name).to.equal('AC3001234567890');
        // The gateway pauses its scan for a GATT session and a connected device
        // stops advertising, so the lookup must come first.
        expect(gateway.calls.indexOf('subscribe')).to.be.lessThan(gateway.calls.indexOf('gattConnect'));
    });

    it('asks only for our own MAC, in lower case', async () => {
        await connectWithName(transport, gateway, 'AC3001234567890');

        expect(gateway.filters).to.deep.equal([{ macs: ['aa:bb:cc:dd:ee:ff'] }]);
    });

    it('drops the name subscription again once the name is known', async () => {
        await connectWithName(transport, gateway, 'AC3001234567890');

        expect(gateway.unsubscribed).to.deep.equal([`name-${MAC}`]);
        expect(timers.count).to.equal(0, 'the name timeout is cleared');
    });

    it('connects without a name when nothing advertises in time', async () => {
        const connecting = transport.connect(() => undefined);
        await Promise.resolve();
        timers.fire();
        await connecting;

        // main.ts then falls back to the device type from the settings.
        expect(transport.name).to.equal(undefined);
        expect(gateway.calls).to.include('gattConnect');
        expect(gateway.unsubscribed).to.deep.equal([`name-${MAC}`]);
    });

    it('ignores an advertisement that carries no name and keeps waiting', async () => {
        const connecting = transport.connect(() => undefined);
        await Promise.resolve();
        gateway.advertise(undefined);
        gateway.advertise('AC5001234567890');
        await connecting;

        expect(transport.name).to.equal('AC5001234567890');
    });

    it('caps a write at the negotiated MTU minus three', async () => {
        gateway.conn = new FakeConnection(247, BLUETTI_CHARS);
        await connectWithName(transport, gateway, 'AC3001234567890');

        // The gateway refuses a longer frame rather than fragmenting it.
        expect(transport.maxWriteLength).to.equal(244);
    });

    it('assumes the smallest possible MTU before the link is up', () => {
        expect(transport.maxWriteLength).to.equal(20);
    });

    it('never claims a controller, so gateway mode registers no used resource', async () => {
        await connectWithName(transport, gateway, 'AC3001234567890');

        expect(transport.controller).to.equal(undefined);
    });

    it('writes frames to ff02 without a response', async () => {
        await connectWithName(transport, gateway, 'AC3001234567890');
        await transport.write(Buffer.from('010302a1b2', 'hex'));

        expect(gateway.conn.writes).to.deep.equal([
            { characteristic: 'ff02', data: Buffer.from('010302a1b2', 'hex'), withoutResponse: true },
        ]);
    });

    it('takes notifications from ff01', async () => {
        await connectWithName(transport, gateway, 'AC3001234567890');
        const seen: Buffer[] = [];
        await transport.startNotifications(data => seen.push(data));
        gateway.conn.emit(Buffer.from('dead', 'hex'));

        expect(gateway.conn.subscribed).to.deep.equal(['ff01']);
        expect(seen).to.deep.equal([Buffer.from('dead', 'hex')]);
    });

    it('refuses a device without the Bluetti characteristics and closes the link', async () => {
        gateway.conn = new FakeConnection(256, [{ serviceUuid: '180f', uuid: '2a19', properties: ['read'] }]);

        const connecting = connectWithName(transport, gateway, 'Some other device');
        await connecting.then(
            () => expect.fail('should have rejected'),
            (err: Error) => expect(err.message).to.match(/does not expose characteristic ff02/),
        );
        // Otherwise the gateway keeps the link open and its scan paused.
        expect(gateway.conn.disconnectCalls).to.equal(1);
    });

    it('reports an unexpected link loss', async () => {
        let lost = 0;
        await connectWithName(transport, gateway, 'AC3001234567890', () => lost++);
        gateway.conn.dropLink('device went away');

        expect(lost).to.equal(1);
    });

    it('stays quiet when we closed the link ourselves', async () => {
        let lost = 0;
        const conn = gateway.conn;
        await connectWithName(transport, gateway, 'AC3001234567890', () => lost++);
        await transport.disconnect();
        conn.dropLink('closed by us');

        expect(conn.disconnectCalls).to.equal(1);
        expect(lost).to.equal(0, 'a disconnect we asked for is not a loss');
    });

    it('survives a second disconnect and forgets the MTU', async () => {
        await connectWithName(transport, gateway, 'AC3001234567890');
        await transport.disconnect();
        await transport.disconnect();

        expect(gateway.conn.disconnectCalls).to.equal(1);
        expect(transport.maxWriteLength).to.equal(20);
    });

    it('rejects when the gateway cannot connect', async () => {
        gateway.connectError = new Error('ble-gateway.0 is not running');

        const connecting = transport.connect(() => undefined);
        await Promise.resolve();
        // Nothing answers the name lookup either when the gateway is down, so
        // the link attempt only starts once that timeout has passed.
        timers.fire();

        await connecting.then(
            () => expect.fail('should have rejected'),
            (err: Error) => expect(err.message).to.equal('ble-gateway.0 is not running'),
        );
    });
});

describe('resolveController', () => {
    /*
     * The adapter opens a controller and announces the same one to the host's
     * registry of used resources. Both go through this, so they cannot drift
     * apart and tell other adapters the wrong thing.
     */
    it('takes the first controller BlueZ reports when none is configured', () => {
        expect(resolveController(undefined, ['hci0', 'hci1'])).to.equal('hci0');
        expect(resolveController('', ['hci1', 'hci0'])).to.equal('hci1', 'BlueZ order wins, not a sorted one');
    });

    it('takes the configured controller when it exists', () => {
        expect(resolveController('hci1', ['hci0', 'hci1'])).to.equal('hci1');
    });

    it('picks none when the configured controller is missing', () => {
        // connect() turns this into a message naming what is available.
        expect(resolveController('hci3', ['hci0', 'hci1'])).to.equal(undefined);
    });

    it('picks none when the host has no controller at all', () => {
        expect(resolveController(undefined, [])).to.equal(undefined);
        expect(resolveController('hci0', [])).to.equal(undefined);
    });
});
