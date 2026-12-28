import { BleGatewayTimeoutError } from './ble-gateway-client';
import type { BleGatewayClient, BleGattConnection } from './ble-gateway-client';
import type { AdapterTimers, BleTransport, ClientLogger } from './transport';

/** The Bluetti MODBUS service and its two characteristics, same as in BlueZ mode. */
const WRITE_UUID = 'ff02';
const NOTIFY_UUID = 'ff01';

/** How long to listen for an advertisement of our device to learn its name. */
const NAME_TIMEOUT_MS = 12000;

/**
 * Talks to the device through the `ble-gateway` adapter, which owns the HCI
 * controller and proxies GATT for us.
 *
 * The gateway pauses its scan for the duration of a GATT session, and a
 * connected device stops advertising anyway, so the advertised name has to be
 * read *before* the link goes up - see {@link resolveName}.
 */
export class GatewayTransport implements BleTransport {
    private conn?: BleGattConnection;
    private closed = false;
    private writeLimit = 20;

    /** Advertised name, resolved from an advertisement during connect(). */
    public name?: string;

    /**
     * Always undefined: in gateway mode the gateway holds the controller, so
     * this adapter must not register one as used.
     */
    public readonly controller = undefined;

    public constructor(
        private readonly address: string,
        private readonly log: ClientLogger,
        private readonly ble: BleGatewayClient,
        private readonly timers: AdapterTimers,
    ) {}

    /**
     * A write without response carries at most `mtu - 3` bytes and the gateway
     * refuses anything longer instead of fragmenting. Before connect() this is
     * the pessimistic value for the smallest possible ATT MTU of 23.
     */
    public get maxWriteLength(): number {
        return this.writeLimit;
    }

    public async connect(onDisconnect: () => void): Promise<void> {
        this.closed = false;
        this.name = await this.resolveName();

        // No explicit mtu: the gateway asks for 256, which leaves room for the
        // largest frame we send (the ~134 byte v2 key exchange). Devices without
        // encryption only ever see 8 byte requests, so they work even on a link
        // that ends up at the 23 byte minimum.
        const conn = await this.ble.gattConnect(this.address);
        this.conn = conn;
        this.writeLimit = conn.mtu - 3;

        for (const uuid of [WRITE_UUID, NOTIFY_UUID]) {
            if (!conn.findCharacteristic(uuid)) {
                // Fail here rather than on the first silent read: a device
                // without ff00 is not a Bluetti, or the gateway connected to the
                // wrong one.
                await this.disconnect();
                throw new Error(
                    `Device ${this.address} does not expose characteristic ${uuid}. ` +
                        `Found: ${conn.characteristics.map(c => c.uuid).join(', ') || 'none'}`,
                );
            }
        }

        conn.onDisconnect((reason: string) => {
            if (this.closed) {
                return;
            }
            this.log.warn(`Gateway reported the link to ${this.address} as lost: ${reason}`);
            onDisconnect();
        });

        this.log.info(
            `Connected to ${this.address}${this.name ? ` (${this.name})` : ''} via the gateway ` +
                `(radio ${conn.radio}, MTU ${conn.mtu})`,
        );
    }

    public async startNotifications(onData: (data: Buffer) => void): Promise<void> {
        if (!this.conn) {
            throw new Error('not connected');
        }
        await this.conn.subscribe(NOTIFY_UUID, onData);
    }

    public async write(data: Buffer): Promise<void> {
        if (!this.conn) {
            throw new Error('not connected');
        }
        await this.conn.write(WRITE_UUID, data, true);
    }

    public async disconnect(): Promise<void> {
        this.closed = true;
        const conn = this.conn;
        this.conn = undefined;
        this.writeLimit = 20;
        await conn?.disconnect().catch((err: Error) => this.log.debug(`gateway disconnect: ${err.message}`));
    }

    /**
     * Listen for an advertisement of our device to pick up its name, which is
     * what the device-type auto-detection goes by. `gattConnect` does not report
     * it, and the gateway stops scanning while a GATT session is open, so this
     * has to run before the link goes up.
     *
     * Best effort: on timeout the caller falls back to the device type from the
     * settings, and main.ts already says so when detection fails.
     */
    private async resolveName(): Promise<string | undefined> {
        const subscriptionId = `name-${this.address}`;
        try {
            return await new Promise<string | undefined>((resolve, reject) => {
                let done = false;
                // A holder, because the timeout callback and the handle it has
                // to clear would otherwise reference each other.
                const wait: { timer?: ioBroker.Timeout } = {};
                const finish = (name?: string): void => {
                    if (!done) {
                        done = true;
                        this.timers.clearTimeout(wait.timer);
                        resolve(name);
                    }
                };
                wait.timer = this.timers.setTimeout(() => finish(undefined), NAME_TIMEOUT_MS);
                this.ble
                    .subscribe(subscriptionId, { macs: [this.address.toLowerCase()] }, packet => {
                        if (packet.localName) {
                            finish(packet.localName);
                        }
                    })
                    .catch((err: Error) => {
                        if (!done) {
                            done = true;
                            this.timers.clearTimeout(wait.timer);
                            reject(err);
                        }
                    });
            });
        } catch (err) {
            // A gateway that is not running is reported by gattConnect right
            // after this, with a better message - do not pre-empt it here.
            const message =
                err instanceof BleGatewayTimeoutError ? 'the gateway did not answer' : (err as Error).message;
            this.log.debug(`Could not resolve the device name via the gateway: ${message}`);
            return undefined;
        } finally {
            // Let the scan resume: it stays paused for the GATT session anyway,
            // but a subscription left behind would keep delivering packets.
            await this.ble.unsubscribe(subscriptionId).catch(() => undefined);
        }
    }
}
