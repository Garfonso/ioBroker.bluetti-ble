import { MODBUS_ADDRESS } from './commands';
import type { DeviceCommand } from './commands';

/** Address, function code + 0x80, exception code, CRC. */
const EXCEPTION_SIZE = 5;

/** What the bytes received so far amount to, seen from the command they answer. */
export type Reply =
    /** A whole frame with a valid CRC, `offset` bytes into the buffer. */
    | { state: 'complete'; frame: Buffer; offset: number }
    /** The device answered with a MODBUS exception. */
    | { state: 'exception'; code: number }
    /** A reply has started, but its end is missing. */
    | { state: 'partial' }
    /** A reply of full length whose CRC does not match. */
    | { state: 'corrupt' }
    /** Nothing that looks like a reply to this command. */
    | { state: 'none' };

/**
 * Look for the reply to `command` in a stream of bytes.
 *
 * The reply does not always start at the first byte: an AC300 sometimes keeps
 * the last byte of a reply back and sends it in front of the next one (seen as
 * 78/79 bytes followed by 80/79 in the retry log). So every position that looks
 * like the start of a reply is tried, and the CRC decides.
 *
 * @param command the command that was sent
 * @param buffer everything received for it so far
 */
export function findReply(command: DeviceCommand, buffer: Buffer): Reply {
    const size = command.responseSize();

    // The undisturbed cases. They do not insist on the header or, for an
    // exception, on the CRC, because nothing else can be meant here.
    if (buffer.length === size && command.isValidResponse(buffer)) {
        return { state: 'complete', frame: buffer, offset: 0 };
    }
    if (command.isExceptionResponse(buffer)) {
        return { state: 'exception', code: buffer[2] };
    }

    const header = command.responseHeader();
    const exceptionHeader = Buffer.from([MODBUS_ADDRESS, command.functionCode + 0x80]);
    let partial = false;
    let corrupt = false;
    for (let offset = 0; offset < buffer.length; offset++) {
        const rest = buffer.subarray(offset);
        if (startsLike(rest, header)) {
            const frame = rest.subarray(0, size);
            if (frame.length < size) {
                partial = true;
            } else if (command.isValidResponse(frame)) {
                return { state: 'complete', frame, offset };
            } else {
                corrupt = true;
            }
        }
        if (startsLike(rest, exceptionHeader)) {
            const frame = rest.subarray(0, EXCEPTION_SIZE);
            if (frame.length < EXCEPTION_SIZE) {
                partial = true;
            } else if (command.isValidResponse(frame)) {
                return { state: 'exception', code: frame[2] };
            }
        }
    }

    // A reply that is still arriving outranks a broken one in front of it.
    if (partial) {
        return { state: 'partial' };
    }
    return { state: corrupt ? 'corrupt' : 'none' };
}

/** Whether `data` begins with `header`, or with as much of it as has arrived. */
function startsLike(data: Buffer, header: Buffer): boolean {
    const length = Math.min(data.length, header.length);
    return data.subarray(0, length).equals(header.subarray(0, length));
}
