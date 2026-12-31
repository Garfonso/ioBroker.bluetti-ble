import { expect } from 'chai';
import type { createBluetooth } from 'node-ble';
import { BlueZTransport } from './bluezTransport';
import type { ClientLogger } from './transport';

/*
 * BlueZ itself needs a Bluetooth controller, so a fake session stands in for
 * node-ble. It pins the order of the calls that decide what the radio does.
 */

interface FakeOptions {
    /** Another program is already discovering. */
    discovering?: boolean;
    /** Methods that reject, by name. */
    fail?: string[];
}

interface FakeBluetooth {
    calls: string[];
    open: typeof createBluetooth;
    /** Drop the link behind the transport's back. */
    drop: () => void;
}

function fakeBluetooth(options: FakeOptions = {}): FakeBluetooth {
    const calls: string[] = [];
    let onDisconnect: (() => void) | undefined;
    const record =
        <T>(name: string, result?: T) =>
        (): Promise<T | undefined> => {
            calls.push(name);
            return options.fail?.includes(name) ? Promise.reject(new Error(`${name} failed`)) : Promise.resolve(result);
        };
    const device = {
        on: (_event: string, cb: () => void) => void (onDisconnect = cb),
        connect: record('connect'),
        disconnect: record('disconnect'),
        getName: () => Promise.resolve('AC3001234567890'),
        gatt: record('gatt', {
            getPrimaryService: () => Promise.resolve({ getCharacteristic: () => Promise.resolve({}) }),
        }),
    };
    const adapter = {
        isPowered: () => Promise.resolve(true),
        isDiscovering: () => Promise.resolve(options.discovering ?? false),
        startDiscovery: record('startDiscovery'),
        stopDiscovery: record('stopDiscovery'),
        waitDevice: record('waitDevice', device),
    };
    const session = {
        bluetooth: {
            dbus: { on: () => undefined },
            adapters: () => Promise.resolve(['hci0']),
            getAdapter: () => Promise.resolve(adapter),
        },
        destroy: () => void calls.push('destroy'),
    };
    return { calls, open: (() => session) as unknown as typeof createBluetooth, drop: () => onDisconnect?.() };
}

function transportOn(open: typeof createBluetooth, debug: string[] = []): BlueZTransport {
    const log: ClientLogger = {
        debug: msg => void debug.push(msg),
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
    };
    return new BlueZTransport('aa:bb:cc:dd:ee:ff', log, undefined, open);
}

describe('BlueZTransport discovery', () => {
    it('stops its discovery as soon as the device is connected', async () => {
        const { calls, open } = fakeBluetooth();
        await transportOn(open).connect(() => undefined);
        expect(calls).to.deep.equal(['startDiscovery', 'waitDevice', 'connect', 'stopDiscovery', 'gatt']);
    });

    it('leaves a discovery alone that another program started', async () => {
        const { calls, open } = fakeBluetooth({ discovering: true });
        await transportOn(open).connect(() => undefined);
        expect(calls).to.deep.equal(['waitDevice', 'connect', 'gatt']);
    });

    it('keeps the connection when the discovery cannot be stopped', async () => {
        const debug: string[] = [];
        const { calls, open } = fakeBluetooth({ fail: ['stopDiscovery'] });
        const transport = transportOn(open, debug);
        await transport.connect(() => undefined);
        expect(transport.name).to.equal('AC3001234567890');
        expect(calls).to.include('gatt');
        expect(debug).to.include('Could not stop the Bluetooth discovery: stopDiscovery failed');
    });

    it('ends the session, and the discovery with it, after a failed connect', async () => {
        const { calls, open } = fakeBluetooth({ fail: ['connect'] });
        const transport = transportOn(open);
        const err = await transport
            .connect(() => undefined)
            .then(
                () => undefined,
                (e: Error) => e,
            );
        expect(err?.message).to.equal('connect failed');
        await transport.disconnect();
        expect(calls).to.include('destroy');
    });
});

describe('BlueZTransport after losing the link', () => {
    it('ends the BlueZ session once, without closing the lost link', async () => {
        const { calls, open, drop } = fakeBluetooth();
        const transport = transportOn(open);
        let lost = 0;
        await transport.connect(() => lost++);
        calls.length = 0;

        drop();
        await transport.disconnect();
        await transport.disconnect();
        expect(calls).to.deep.equal(['destroy']);
        expect(lost).to.equal(1);
    });

    it('stays quiet about later events of the old connection', async () => {
        const { open, drop } = fakeBluetooth();
        const transport = transportOn(open);
        let lost = 0;
        await transport.connect(() => lost++);

        drop();
        await transport.disconnect();
        drop();
        expect(lost).to.equal(1);
    });

    it('closes the link when it is still up', async () => {
        const { calls, open } = fakeBluetooth();
        const transport = transportOn(open);
        await transport.connect(() => undefined);
        calls.length = 0;

        await transport.disconnect();
        expect(calls).to.deep.equal(['disconnect', 'destroy']);
    });
});
