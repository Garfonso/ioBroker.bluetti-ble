export interface ClientLogger {
    debug(msg: string): void;
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
}

/** Adapter-backed timers so all timeouts are cleaned up on unload. */
export interface AdapterTimers {
    setTimeout: (cb: () => void, ms: number) => ioBroker.Timeout | undefined;
    clearTimeout: (handle: ioBroker.Timeout | undefined) => void;
}

/**
 * The byte pipe to one Bluetti device: a connected GATT link with the notify
 * characteristic (ff01) delivering frames and the write characteristic (ff02)
 * taking them.
 *
 * Everything above this - MODBUS framing, the command queue, retries and the v2
 * encryption handshake - is transport-agnostic, so the same {@link
 * import('./bluetoothClient').BluetoothClient} drives either a controller this
 * process owns (BlueZ over D-Bus) or one the ble-gateway adapter owns on our
 * behalf.
 */
export interface BleTransport {
    /**
     * Open the link and resolve the Bluetti characteristics. Rejects if the
     * device cannot be found or the service is missing.
     *
     * @param onDisconnect called when the link drops on its own; not called for
     * a {@link disconnect} we asked for
     */
    connect(onDisconnect: () => void): Promise<void>;

    /** Advertised device name, set by {@link connect} where the transport knows it. */
    readonly name?: string;

    /** Which controller this transport occupies, for the used-resources registry. */
    readonly controller?: string;

    /**
     * Start delivering notifications of ff01.
     *
     * @param onData receives each notification as it arrives, in order
     */
    startNotifications(onData: (data: Buffer) => void): Promise<void>;

    /**
     * Write one frame to ff02, without a response (what Bluetti expects).
     *
     * @param data the frame, at most {@link maxWriteLength} bytes
     */
    write(data: Buffer): Promise<void>;

    /**
     * Largest frame {@link write} accepts. BlueZ fragments for us, the gateway
     * refuses anything above the negotiated MTU minus 3.
     */
    readonly maxWriteLength: number;

    /** Close the link. Never rejects. */
    disconnect(): Promise<void>;
}
