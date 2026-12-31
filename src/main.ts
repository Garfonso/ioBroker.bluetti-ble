/*
 * ioBroker Bluetti BLE adapter.
 * MODBUS-over-Bluetooth port of warhammerkid/bluetti_mqtt.
 */
import * as utils from '@iobroker/adapter-core';
import { ReadHoldingRegisters, WriteSingleRegister } from './lib/commands';
import type { DeviceField, FieldValue } from './lib/fields';
import { stateMeta } from './lib/stateroles';
import { BluetoothClient, ModbusError } from './lib/bluetoothClient';
import { BleGatewayClient } from './lib/ble-gateway-client';
import { BlueZTransport } from './lib/bluezTransport';
import { buildDevice, coveredNames, detectFromName, resolvePackIndex, SUPPORTED_TYPES } from './lib/devices';
import type { DeviceDefinition } from './lib/devices';
import { GatewayTransport } from './lib/gatewayTransport';
import { COMMANDS, HELP } from './lib/help';
import { resolveController } from './lib/transport';
import type { BleTransport } from './lib/transport';
import { bluetoothControllerUsers, claimBluetoothController, usedBySuffix } from './lib/used-resources';

// Bounds mirror admin/jsonConfig.json (min/max of the pollInterval field).
const POLL_INTERVAL_MIN = 2;
const POLL_INTERVAL_MAX = 3600;
const POLL_INTERVAL_DEFAULT = 10;

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const PACK_SELECT_REGISTER = 3006;
/** Time to wait after switching packs before the new pack data is readable. */
const PACK_SWITCH_DELAY_MS = 3000;
/** Consecutive failed poll cycles tolerated before info.connection drops to false. */
const POLL_FAILURES_BEFORE_DISCONNECT = 3;

class BluettiBle extends utils.Adapter {
    private client?: BluetoothClient;
    /** Set in gateway mode only; owns the link to the ble-gateway instance. */
    private ble?: BleGatewayClient;
    private device?: DeviceDefinition;
    private pollTimer?: ioBroker.Timeout;
    private reconnectTimer?: ioBroker.Timeout;
    private polling = false;
    private stopping = false;
    /** Consecutive failed poll cycles (transient BLE errors), for info.connection. */
    private pollFailures = 0;
    /** Whether writing registers is permitted (see resolveWriteMode). */
    private writesAllowed = false;
    /** Register start addresses already warned about (avoid log spam). */
    private readonly modbusWarned = new Set<number>();
    /** Pack numbers whose objects have been created. */
    private readonly createdPacks = new Set<number>();

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'bluetti-ble' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private async onReady(): Promise<void> {
        await this.setState('info.connection', { val: false, ack: true });

        const mac = (this.config.macAddress || '').trim();
        if (!MAC_RE.test(mac)) {
            this.log.error(`Invalid or missing MAC address: "${mac}". Configure it in the adapter settings.`);
            return;
        }
        // Keep the interval inside the bounds the admin UI offers, so a value
        // edited past the form (or a broken config) cannot produce a hot poll
        // loop or a timer that effectively never fires.
        if (!(this.config.pollInterval > 0)) {
            this.config.pollInterval = POLL_INTERVAL_DEFAULT;
        } else if (this.config.pollInterval < POLL_INTERVAL_MIN) {
            this.log.warn(`Polling interval ${this.config.pollInterval}s is too short, using ${POLL_INTERVAL_MIN}s.`);
            this.config.pollInterval = POLL_INTERVAL_MIN;
        } else if (this.config.pollInterval > POLL_INTERVAL_MAX) {
            this.log.warn(`Polling interval ${this.config.pollInterval}s is too long, using ${POLL_INTERVAL_MAX}s.`);
            this.config.pollInterval = POLL_INTERVAL_MAX;
        }

        if (this.gatewayMode) {
            const instance = (this.config.gatewayInstance || 'ble-gateway.0').trim();
            this.log.info(`Using the Bluetooth controller of ${instance}`);
            this.ble = new BleGatewayClient(this, instance);
        } else {
            await this.announceController();
        }

        this.subscribeStates('*');
        await this.connectLoop(mac);
    }

    /** Whether the ble-gateway adapter owns the controller instead of us. */
    private get gatewayMode(): boolean {
        return (this.config.connectionMode || 'direct') === 'gateway';
    }

    /**
     * The byte pipe to the device, either a controller of this host or the one
     * the gateway holds. Everything above it is identical.
     *
     * @param mac
     */
    private buildTransport(mac: string): BleTransport {
        const timers = {
            setTimeout: (cb: () => void, ms: number) => this.setTimeout(cb, ms),
            clearTimeout: (handle: ioBroker.Timeout | undefined) => this.clearTimeout(handle),
        };
        if (this.ble) {
            return new GatewayTransport(mac, this.log, this.ble, timers);
        }
        return new BlueZTransport(mac, this.log, (this.config.controller || '').trim() || undefined);
    }

    /**
     * Connect with retry, then build objects and start polling.
     *
     * @param mac
     */
    private async connectLoop(mac: string): Promise<void> {
        if (this.stopping) {
            return;
        }
        const transport = this.buildTransport(mac);
        const client = new BluetoothClient(
            mac,
            this.log,
            () => this.handleDisconnect(mac),
            {
                setTimeout: (cb, ms) => this.setTimeout(cb, ms),
                clearTimeout: handle => this.clearTimeout(handle),
            },
            transport,
        );
        this.client = client;
        try {
            await client.connect();
        } catch (err) {
            if (this.client !== client) {
                return;
            }
            this.log.warn(`Connection failed: ${(err as Error).message}. Retrying in 15s.`);
            await client.disconnect().catch(() => undefined);
            this.scheduleReconnect(mac, 15000);
            return;
        }

        const device = this.resolveDevice(client.name);
        if (!device) {
            this.log.error(
                `Could not determine device type. Advertised name: "${client.name ?? '?'}". ` +
                    `Set the device type manually in settings. Supported: ${SUPPORTED_TYPES.join(', ')}.`,
            );
            await client.disconnect().catch(() => undefined);
            return;
        }
        this.device = device;
        this.log.info(`Using device profile: ${device.type}`);
        this.writesAllowed = this.resolveWriteMode(device);

        const encrypted = this.resolveEncryption(device);
        try {
            await client.beginSession(encrypted);
        } catch (err) {
            // If the link drops during the handshake, this only fails after the
            // reconnect has started. The newer attempt must be left alone then.
            if (this.client !== client) {
                return;
            }
            this.log.warn(`Session setup failed: ${(err as Error).message}. Retrying in 15s.`);
            await client.disconnect().catch(() => undefined);
            this.scheduleReconnect(mac, 15000);
            return;
        }

        await this.createObjects(device);
        this.pollFailures = 0;
        await this.setState('info.connection', { val: true, ack: true });
        await this.poll();
    }

    /**
     * Decide whether the adapter may write registers. "auto" keeps experimental
     * (unverified) device profiles read-only so a wrong register cannot be
     * written by accident; "off" is a hard read-only safe mode.
     *
     * @param device
     */
    private resolveWriteMode(device: DeviceDefinition): boolean {
        const mode = (this.config.writeMode || 'auto').trim();
        if (mode === 'off') {
            this.log.info('Write mode "off": read-only, the adapter will not write to the device.');
            return false;
        }
        if (mode === 'on') {
            if (device.experimental) {
                this.log.warn(
                    `Write mode "on" with the experimental ${device.type} profile: its registers are ` +
                        `unverified, writing them may have unintended effects.`,
                );
            }
            return true;
        }
        if (device.experimental) {
            this.log.info(
                `Device profile ${device.type} is experimental, so the adapter stays read-only. ` +
                    `Set "Allow writing to the device" to "On" to enable controls.`,
            );
            return false;
        }
        return true;
    }

    /** Decide whether to use the encrypted v2 protocol (config override wins). */
    private resolveEncryption(device: DeviceDefinition): boolean {
        const mode = (this.config.encryption || 'auto').trim();
        if (mode === 'on') {
            return true;
        }
        if (mode === 'off') {
            return false;
        }
        return !!device.encrypted;
    }

    private resolveDevice(name?: string): DeviceDefinition | undefined {
        const configured = (this.config.deviceType || 'auto').trim();
        if (configured && configured !== 'auto') {
            return buildDevice(configured);
        }
        if (name) {
            const detected = detectFromName(name);
            if (detected) {
                return buildDevice(detected.type);
            }
        }
        return undefined;
    }

    private handleDisconnect(mac: string): void {
        if (this.stopping) {
            return;
        }
        this.pollFailures = 0;
        void this.setState('info.connection', { val: false, ack: true });
        this.clearTimers();
        this.scheduleReconnect(mac, 5000);
    }

    private scheduleReconnect(mac: string, delayMs: number): void {
        if (this.stopping) {
            return;
        }
        this.clearTimers();
        this.reconnectTimer = this.setTimeout(() => {
            void this.connectLoop(mac);
        }, delayMs);
    }

    private clearTimers(): void {
        if (this.pollTimer) {
            this.clearTimeout(this.pollTimer);
            this.pollTimer = undefined;
        }
        if (this.reconnectTimer) {
            this.clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
    }

    // --- Polling --------------------------------------------------------------

    private async poll(): Promise<void> {
        if (this.polling || this.stopping || !this.client?.connected || !this.device) {
            return;
        }
        this.polling = true;
        try {
            const merged: Record<string, FieldValue> = {};
            for (const cmd of this.device.pollingCommands) {
                try {
                    const body = await this.client.perform(cmd);
                    Object.assign(merged, this.device.struct.parse(cmd.startingAddress, body));
                } catch (err) {
                    if (err instanceof ModbusError) {
                        // The device does not support this register range - skip it
                        // and keep polling the rest. Warn once per range, then quietly.
                        const msg = `Device rejected registers ${cmd.startingAddress}+${cmd.quantity} (MODBUS exception ${err.code}); skipping this range`;
                        if (this.modbusWarned.has(cmd.startingAddress)) {
                            this.log.debug(msg);
                        } else {
                            this.modbusWarned.add(cmd.startingAddress);
                            this.log.warn(msg);
                        }
                        continue;
                    }
                    throw err;
                }
            }
            this.device.postParse?.(merged);
            await this.writeValues('', merged);

            if (this.config.pollPacks && this.device.packPollingCommands.length) {
                await this.pollPacks();
            }

            this.pollFailures = 0;
            await this.setState('info.connection', { val: true, ack: true });
        } catch (err) {
            // A single command failing (BLE timeout / corrupt frame) does not mean
            // the link is down. Only report disconnected after several consecutive
            // failed cycles, or immediately if the BLE link actually dropped.
            this.pollFailures++;
            const linkDown = !this.client?.connected;
            const level = linkDown || this.pollFailures >= POLL_FAILURES_BEFORE_DISCONNECT ? 'warn' : 'debug';
            this.log[level](`Polling failed (${this.pollFailures}x): ${(err as Error).message}`);
            if (linkDown || this.pollFailures >= POLL_FAILURES_BEFORE_DISCONNECT) {
                await this.setState('info.connection', { val: false, ack: true });
            }
        } finally {
            this.polling = false;
        }

        // After a lost link the reconnect starts polling again. A timer set here
        // would survive it and poll a second time, next to the new one.
        if (!this.stopping && this.client?.connected) {
            this.pollTimer = this.setTimeout(() => void this.poll(), this.config.pollInterval * 1000);
        }
    }

    private async pollPacks(): Promise<void> {
        if (!this.client || !this.device) {
            return;
        }
        const written = new Set<number>();
        for (let pack = 1; pack <= this.device.packNumMax; pack++) {
            try {
                // Select the pack. The device replies with MODBUS exception 5
                // ("acknowledge" - accepted, needs time), which is expected and
                // not a failure. Then wait for the pack data to switch.
                if (this.device.packNumMax > 1) {
                    if (!this.writesAllowed) {
                        // Selecting a pack means writing register 3006.
                        this.log.debug('Skipping pack polling: selecting a pack requires writing.');
                        return;
                    }
                    await this.selectPack(pack);
                    await this.delay(PACK_SWITCH_DELAY_MS);
                }

                const parsed: Record<string, FieldValue> = {};
                for (const cmd of this.device.packPollingCommands) {
                    const body = await this.client.perform(cmd);
                    Object.assign(parsed, this.device.struct.parse(cmd.startingAddress, body));
                }

                // Label by the pack number the device actually reported, so a
                // single pack in any slot lands in the right channel. A reading
                // outside the profile's range is not trusted: it would create
                // channels for packs that cannot exist, and there is no code
                // path that removes them again (repository review, 2026-12-28).
                const max = this.device.packNumMax;
                const idx = resolvePackIndex(parsed.pack_num, pack, max);
                if (typeof parsed.pack_num === 'number' && parsed.pack_num > max) {
                    this.log.debug(
                        `Pack ${pack} reported pack number ${parsed.pack_num}, above the ${max} pack(s) ` +
                            `this device can have - filing the reading under ${pack}`,
                    );
                }
                if (written.has(idx)) {
                    continue;
                }
                written.add(idx);
                await this.ensurePackObjects(idx);
                await this.writeValues(`packs.${idx}.`, parsed);
            } catch (err) {
                if (err instanceof ModbusError) {
                    this.log.debug(`Pack ${pack} read rejected (MODBUS exception ${err.code})`);
                    continue;
                }
                throw err;
            }
        }
    }

    /** Select a pack for reading, tolerating the "acknowledge" exception. */
    private async selectPack(pack: number): Promise<void> {
        try {
            await this.client!.perform(new WriteSingleRegister(PACK_SELECT_REGISTER, pack));
        } catch (err) {
            // Exception 5 (acknowledge) is the normal response to a pack switch.
            if (!(err instanceof ModbusError)) {
                throw err;
            }
        }
    }

    /** Create the channel + states for a pack the first time it responds. */
    private async ensurePackObjects(pack: number): Promise<void> {
        if (!this.device || this.createdPacks.has(pack)) {
            return;
        }
        this.createdPacks.add(pack);
        // Every segment of an object id needs its own object, so "packs" has to
        // exist before "packs.<n>" (repository check E3009).
        await this.setObjectNotExistsAsync('packs', {
            type: 'folder',
            common: { name: 'Battery packs' },
            native: {},
        });
        await this.setObjectNotExistsAsync(`packs.${pack}`, {
            type: 'channel',
            common: { name: `Battery pack ${pack}` },
            native: {},
        });
        const packNames = coveredNames(this.device, this.device.packPollingCommands);
        for (const field of packNames.values()) {
            await this.createStateObject(`packs.${pack}.`, field, this.device);
        }
    }

    private async writeValues(prefix: string, values: Record<string, FieldValue>): Promise<void> {
        for (const [name, value] of Object.entries(values)) {
            const val = Array.isArray(value) ? JSON.stringify(value) : value;
            await this.setState(`${prefix}${name}`, { val, ack: true });
        }
    }

    // --- Object creation ------------------------------------------------------

    private async createObjects(device: DeviceDefinition): Promise<void> {
        const rootNames = coveredNames(device, device.pollingCommands);
        // Fields that postParse fills in: their address is never polled, so
        // coveredNames does not see them, but they still need a state.
        for (const name of device.derivedFields ?? []) {
            const field = device.struct.fields.find(f => f.name === name);
            if (field && !rootNames.has(name)) {
                rootNames.set(name, field);
            }
        }
        for (const field of rootNames.values()) {
            await this.createStateObject('', field, device);
        }
        // Pack channels/states are created on demand as packs respond (see
        // ensurePackObjects), so disconnected packs do not produce empty objects.
    }

    private async createStateObject(prefix: string, field: DeviceField, device: DeviceDefinition): Promise<void> {
        const writable = !prefix && !!device.struct.writableField(field.name) && this.writesAllowed;
        const meta = stateMeta(field, writable);
        const common: ioBroker.StateCommon = {
            name: field.name.replace(/_/g, ' '),
            type: meta.type,
            role: field.role ?? meta.role,
            read: true,
            write: writable,
        };
        // A level.* role promises a writable state. In read-only mode the field
        // role from the device profile would contradict common.write (E1011).
        if (!writable && common.role.startsWith('level')) {
            common.role = meta.role;
        }
        const unit = field.unit ?? meta.unit;
        if (unit) {
            common.unit = unit;
        }
        if (field.min !== undefined) {
            common.min = field.min;
        }
        if (field.max !== undefined) {
            common.max = field.max;
        }
        if (field.enumMap) {
            common.states = { ...field.enumMap };
        }
        await this.extendObject(`${prefix}${field.name}`, { type: 'state', common, native: {} });
    }

    // --- Controls -------------------------------------------------------------

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        // First: the gateway client watches its instance's `alive` state to
        // notice a restart. That state is acked and foreign, so it would not
        // survive the guards below.
        this.ble?.handleStateChange(id, state);

        if (!state || state.ack || !this.device || !this.client?.connected) {
            return;
        }
        const name = id.substring(id.lastIndexOf('.') + 1);
        // Only root-level states are controls. Pack states repeat field names
        // (packs.<n>.pack_num vs. the writable root pack_num), so matching on
        // the last path segment alone would write a register for a state that
        // was created read-only.
        if (id !== `${this.namespace}.${name}`) {
            return;
        }
        const field = this.device.struct.writableField(name);
        if (!field) {
            return;
        }
        if (!this.writesAllowed) {
            this.log.warn(`Ignoring write to ${name}: the adapter is in read-only mode.`);
            return;
        }

        try {
            const register = field.toRegister(state.val);
            await this.client.perform(new WriteSingleRegister(field.address, register));
            this.log.info(`Set ${name} = ${String(state.val)} (register ${field.address} = ${register})`);
            await this.setState(id, { val: state.val, ack: true });
        } catch (err) {
            this.log.warn(`Failed to set ${name}: ${(err as Error).message}`);
        }
    }

    // --- Register tooling (for reverse-engineering controls) -------------------

    /**
     * Message handler used to read/scan/write raw MODBUS registers. Useful for
     * finding undocumented settings: dump a range, change the setting in the
     * Bluetti app, dump again and diff to see which register changed.
     *
     * Commands (obj.command):
     *  - readRegisters { address, quantity }  -> { values: number[] }
     *  - scanRange     { start, end }         -> { registers: { addr: value } }
     *  - writeRegister { address, value }     -> { ok: true }
     *
     * @param obj
     */
    /**
     * Tell the host which Bluetooth controller this instance occupies, so other
     * adapters leave it alone - bluetooth-player streaming audio on the same
     * radio would disturb our link, and the other way round. Also warns when
     * another instance announced the same controller.
     *
     * Direct mode only: in gateway mode the gateway holds the controller and
     * announces it itself. Does nothing without js-controller 8.
     */
    private async announceController(): Promise<void> {
        const available = await BlueZTransport.listControllers();
        // The same rule the transport opens the controller by: announcing one
        // and opening another would mislead every other adapter on the host.
        // undefined means the requested controller is not there, which connect()
        // reports with a proper message.
        const name = resolveController((this.config.controller || '').trim() || undefined, available);
        const id = /^hci(\d+)$/.exec(name ?? '')?.[1];
        if (id === undefined) {
            this.log.debug(`Not announcing a Bluetooth controller: "${name ?? ''}" is not an hciN name`);
            return;
        }
        await claimBluetoothController(this, Number(id));
    }

    /**
     * Options for the controller field of the settings dialog. Asked for by
     * jsonConfig's selectSendTo, so the shape is fixed: an array of
     * `{ value, label }`.
     *
     * The field is hidden in gateway mode, but answer anyway rather than
     * leaving the dialog waiting if it ever asks.
     */
    private async listControllers(): Promise<Array<Record<string, unknown>>> {
        const options: Array<Record<string, unknown>> = [{ value: '', label: 'Automatic (first controller)' }];
        const users = await bluetoothControllerUsers(this);
        for (const name of await BlueZTransport.listControllers()) {
            // Mark the ones another instance announced, so a user with two
            // controllers can see which one to avoid.
            options.push({ value: name, label: `${name}${usedBySuffix(users, name)}` });
        }
        return options;
    }

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        const respond = (payload: Record<string, unknown> | Array<Record<string, unknown>>): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
        };
        // Needs neither a device nor a gateway, so nothing may fail before it.
        if (obj.command === 'help') {
            respond({ help: HELP, commands: COMMANDS });
            return;
        }
        // Before the guards: gattNotify and gattDisconnected arrive as messages
        // and must reach the gateway client even while we are still connecting.
        if (this.ble?.handleMessage(obj)) {
            return;
        }
        // The settings dialog asks before there is a device, so answer this one
        // outside the "connected" guard.
        if (obj.command === 'listControllers') {
            respond(await this.listControllers());
            return;
        }
        if (!this.client?.connected) {
            respond({ error: 'not connected to a device' });
            return;
        }
        const msg = (obj.message ?? {}) as Record<string, unknown>;
        const num = (v: unknown, def = 0): number => (typeof v === 'number' ? v : Number(v) || def);

        try {
            switch (obj.command) {
                case 'readRegisters': {
                    const address = num(msg.address);
                    const quantity = num(msg.quantity, 1);
                    const values = await this.readRegisters(address, quantity);
                    respond({ address, quantity, values });
                    break;
                }
                case 'scanRange': {
                    const start = num(msg.start);
                    const end = num(msg.end, start);
                    const registers = await this.scanRange(start, end);
                    respond({ start, end, registers });
                    break;
                }
                case 'writeRegister': {
                    if (!this.writesAllowed) {
                        respond({ error: 'adapter is in read-only mode (see "Allow writing to the device")' });
                        break;
                    }
                    const address = num(msg.address);
                    const value = num(msg.value);
                    try {
                        await this.client.writeRegister(address, value);
                    } catch (err) {
                        if (err instanceof ModbusError) {
                            respond({ error: `the device rejected the write (${err.message})`, address, value });
                            break;
                        }
                        throw err;
                    }
                    respond({ ok: true, address, value });
                    break;
                }
                default:
                    respond({ error: `unknown command "${obj.command}"` });
            }
        } catch (err) {
            respond({ error: (err as Error).message });
        }
    }

    /** Read `quantity` holding registers starting at `address` as uint16 values. */
    private async readRegisters(address: number, quantity: number): Promise<number[]> {
        const body = await this.client!.perform(new ReadHoldingRegisters(address, quantity));
        const values: number[] = [];
        for (let i = 0; i + 1 < body.length; i += 2) {
            values.push(body.readUInt16BE(i));
        }
        return values;
    }

    /** Scan [start, end] in small chunks, returning the readable registers. */
    private async scanRange(start: number, end: number): Promise<Record<number, number>> {
        const result: Record<number, number> = {};
        const chunk = 16;
        for (let addr = start; addr <= end; addr += chunk) {
            const quantity = Math.min(chunk, end - addr + 1);
            try {
                const values = await this.readRegisters(addr, quantity);
                values.forEach((v, i) => (result[addr + i] = v));
            } catch (err) {
                if (!(err instanceof ModbusError)) {
                    throw err;
                }
                // Chunk unreadable as a whole - probe each register individually.
                for (let a = addr; a < addr + quantity; a++) {
                    try {
                        result[a] = (await this.readRegisters(a, 1))[0];
                    } catch (inner) {
                        if (!(inner instanceof ModbusError)) {
                            throw inner;
                        }
                    }
                }
            }
        }
        return result;
    }

    private onUnload(callback: () => void): void {
        this.stopping = true;
        this.clearTimers();
        const done = (): void => {
            try {
                callback();
            } catch {
                /* ignore */
            }
        };
        // Closing the gateway client drops the GATT connection on the gateway
        // side too, so it runs after our own disconnect.
        const closeGateway = (): void => {
            if (this.ble) {
                this.ble.destroy().then(done, done);
            } else {
                done();
            }
        };
        if (this.client) {
            this.client.disconnect().then(closeGateway, closeGateway);
        } else {
            closeGateway();
        }
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new BluettiBle(options);
} else {
    (() => new BluettiBle())();
}
