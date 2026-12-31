import { createBluetooth } from 'node-ble';
import type { Adapter, Device, GattCharacteristic } from 'node-ble';
import type { EventEmitter } from 'node:events';
import { resolveController } from './transport';
import type { BleTransport, ClientLogger } from './transport';

const SERVICE_UUID = '0000ff00-0000-1000-8000-00805f9b34fb';
const WRITE_UUID = '0000ff02-0000-1000-8000-00805f9b34fb';
const NOTIFY_UUID = '0000ff01-0000-1000-8000-00805f9b34fb';

const CONNECT_TIMEOUT_MS = 30000;

/**
 * Talks to the device through BlueZ over D-Bus, with this process owning the
 * Bluetooth controller. node-ble does not grab the HCI adapter exclusively, so
 * it coexists with the system Bluetooth stack - but not with an adapter that
 * drives the same controller through raw HCI sockets (ble-gateway does), which
 * is what the used-resources registration in main.ts is for.
 */
export class BlueZTransport implements BleTransport {
    private destroyBluetooth?: () => void;
    private adapter?: Adapter;
    private device?: Device;
    private writeChar?: GattCharacteristic;
    private notifyChar?: GattCharacteristic;
    private closed = false;
    private busErrorSeen = false;
    private onDisconnect?: () => void;

    name?: string;
    controller?: string;

    /** BlueZ splits a long write into several ATT packets by itself. */
    readonly maxWriteLength = 512;

    constructor(
        private readonly address: string,
        private readonly log: ClientLogger,
        /** Controller to use, e.g. "hci0"; the first one BlueZ offers by default. */
        private readonly requestedController?: string,
        /** Opens the BlueZ session; replaced in tests. */
        private readonly openBluetooth: typeof createBluetooth = createBluetooth,
    ) {}

    async connect(onDisconnect: () => void): Promise<void> {
        this.closed = false;
        this.busErrorSeen = false;
        this.onDisconnect = onDisconnect;

        const { bluetooth, destroy } = this.openBluetooth();
        this.destroyBluetooth = destroy;

        // The bus is not part of node-ble's public API and therefore missing from
        // its type declarations, hence the cast.
        const bus = (bluetooth as { dbus?: EventEmitter }).dbus;
        if (bus) {
            bus.on('error', (err: Error) => this.handleBusError(err));
        } else {
            this.log.warn('node-ble no longer exposes the D-Bus connection, bus errors cannot be handled');
        }

        // defaultAdapter() just takes adapters()[0]; resolving the name ourselves
        // costs nothing and tells us which controller we occupy.
        const available = await bluetooth.adapters();
        if (!available.length) {
            throw new Error('No Bluetooth controller found');
        }
        const chosen = resolveController(this.requestedController, available);
        if (!chosen) {
            throw new Error(
                `Bluetooth controller ${this.requestedController} not found. Available: ${available.join(', ')}`,
            );
        }
        this.controller = chosen;
        this.adapter = await bluetooth.getAdapter(this.controller);

        if (!(await this.adapter.isPowered())) {
            throw new Error(`Bluetooth controller ${this.controller} is not powered on`);
        }
        const startedDiscovery = !(await this.adapter.isDiscovering());
        if (startedDiscovery) {
            await this.adapter.startDiscovery();
        }

        this.log.debug(`Waiting for device ${this.address} on ${this.controller}...`);
        // A local reference, because losing the link clears the field, also
        // while the steps below are still running.
        const device = await this.adapter.waitDevice(this.address.toUpperCase(), CONNECT_TIMEOUT_MS);
        this.device = device;

        device.on('disconnect', () => this.handleDisconnect());

        await device.connect();
        if (startedDiscovery) {
            await this.stopDiscovery(this.adapter);
        }
        this.name = await device.getName().catch(() => undefined);
        this.log.info(`Connected to ${this.address}${this.name ? ` (${this.name})` : ''}`);

        const gatt = await device.gatt();
        const service = await gatt.getPrimaryService(SERVICE_UUID);
        this.writeChar = await service.getCharacteristic(WRITE_UUID);
        this.notifyChar = await service.getCharacteristic(NOTIFY_UUID);
    }

    /**
     * End the discovery started in {@link connect}. BlueZ would otherwise keep
     * scanning for as long as our D-Bus connection exists, on the same radio that
     * carries the link to the device. A failure costs radio time only, so it must
     * not fail the connection.
     *
     * @param adapter the controller the discovery runs on
     */
    private async stopDiscovery(adapter: Adapter): Promise<void> {
        try {
            await adapter.stopDiscovery();
            this.log.debug('Connected, stopped the Bluetooth discovery');
        } catch (err) {
            this.log.debug(`Could not stop the Bluetooth discovery: ${(err as Error).message}`);
        }
    }

    async startNotifications(onData: (data: Buffer) => void): Promise<void> {
        if (!this.notifyChar) {
            throw new Error('not connected');
        }
        await this.notifyChar.startNotifications();
        this.notifyChar.on('valuechanged', (data: Buffer) => onData(data));
    }

    async write(data: Buffer): Promise<void> {
        if (!this.writeChar) {
            throw new Error('not connected');
        }
        await this.writeChar.writeValue(data, { type: 'command' });
    }

    async disconnect(): Promise<void> {
        this.closed = true;
        try {
            await this.notifyChar?.stopNotifications();
        } catch {
            /* ignore */
        }
        try {
            await this.device?.disconnect();
        } catch {
            /* ignore */
        }
        try {
            this.destroyBluetooth?.();
        } catch {
            /* ignore */
        }
        this.destroyBluetooth = undefined;
        this.writeChar = undefined;
        this.notifyChar = undefined;
        this.device = undefined;
    }

    /**
     * dbus-next forwards stream errors, a failed handshake and a failed "Hello"
     * as an "error" event on the bus. Node turns an unhandled one into an
     * uncaught exception, which would take the whole process down - in compact
     * mode that is js-controller with every other adapter inside it. So treat a
     * broken bus like a disconnected device and let the adapter reconnect.
     *
     * @param err the error dbus-next emitted on the bus
     */
    private handleBusError(err: Error): void {
        if (this.closed) {
            // disconnect() ends the socket, which races a handshake that is
            // still in flight: dbus-next then writes to an ended stream.
            this.log.debug(`D-Bus error while shutting down: ${err.message}`);
            return;
        }
        if (this.busErrorSeen) {
            // A dying stream usually emits more than once.
            this.log.debug(`Further D-Bus error: ${err.message}`);
            return;
        }
        this.busErrorSeen = true;
        this.log.warn(`D-Bus connection to BlueZ failed: ${err.message}`);
        this.handleDisconnect();
    }

    private handleDisconnect(): void {
        if (this.closed) {
            return;
        }
        // There is no link left to close, and on a broken bus the call would
        // never return. What disconnect() still has to do is end the session.
        this.writeChar = undefined;
        this.notifyChar = undefined;
        this.device = undefined;
        this.onDisconnect?.();
    }

    /** Controllers BlueZ offers, for the settings dialog. Never throws. */
    static async listControllers(): Promise<string[]> {
        const { bluetooth, destroy } = createBluetooth();
        try {
            return await bluetooth.adapters();
        } catch {
            return [];
        } finally {
            try {
                destroy();
            } catch {
                /* ignore */
            }
        }
    }
}
