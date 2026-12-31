import { expect } from 'chai';
import { ReadHoldingRegisters, WriteSingleRegister } from './commands';
import type { DeviceCommand } from './commands';
import { modbusCrc } from './crc';
import { findReply } from './reply';

/** Append the CRC to a frame body. */
function frame(...body: number[]): Buffer {
    const buf = Buffer.alloc(body.length + 2);
    Buffer.from(body).copy(buf);
    buf.writeUInt16LE(modbusCrc(buf.subarray(0, body.length)), body.length);
    return buf;
}

describe('findReply', () => {
    const read = new ReadHoldingRegisters(100, 2);
    const readReply = frame(1, 3, 4, 0x12, 0x34, 0x56, 0x78);
    const write = new WriteSingleRegister(3006, 2);

    const cases: Array<[string, DeviceCommand, Buffer, ReturnType<typeof findReply>]> = [
        ['nothing', read, Buffer.alloc(0), { state: 'none' }],
        ['a whole reply', read, readReply, { state: 'complete', frame: readReply, offset: 0 }],
        ['the beginning of a reply', read, readReply.subarray(0, 8), { state: 'partial' }],
        ['a single stray byte', read, Buffer.from([0xa7]), { state: 'none' }],
        [
            'a reply behind a stray byte',
            read,
            Buffer.concat([Buffer.from([0xa7]), readReply]),
            { state: 'complete', frame: readReply, offset: 1 },
        ],
        [
            'a reply behind a stray byte that equals the address',
            read,
            Buffer.concat([Buffer.from([1]), readReply]),
            { state: 'complete', frame: readReply, offset: 1 },
        ],
        [
            // As long as a reply, which used to count as a corrupt one.
            'the beginning of a reply behind a stray byte',
            read,
            Buffer.concat([Buffer.from([0xa7]), readReply.subarray(0, 8)]),
            { state: 'partial' },
        ],
        [
            'a reply in front of a stray byte',
            read,
            Buffer.concat([readReply, Buffer.from([0xa7])]),
            { state: 'complete', frame: readReply, offset: 0 },
        ],
        ['the reply to a longer read', read, frame(1, 3, 6, 0, 1, 0, 2, 0, 3), { state: 'none' }],
        ['a broken reply', read, Buffer.from([1, 3, 4, 0, 0, 0, 0, 0, 0]), { state: 'corrupt' }],
        ['the echo of a write', write, write.frame, { state: 'complete', frame: write.frame, offset: 0 }],
        ['an exception without its CRC', write, Buffer.from([1, 0x86, 5]), { state: 'exception', code: 5 }],
        ['an exception before its code', write, Buffer.from([1, 0x86]), { state: 'partial' }],
        [
            'an exception behind a stray byte',
            write,
            Buffer.concat([Buffer.from([0xa7]), frame(1, 0x86, 5)]),
            { state: 'exception', code: 5 },
        ],
        [
            'an exception behind the rest of another reply',
            write,
            Buffer.concat([readReply.subarray(2), frame(1, 0x86, 5)]),
            { state: 'exception', code: 5 },
        ],
    ];

    for (const [name, command, buffer, expected] of cases) {
        it(`recognizes ${name}`, () => {
            expect(findReply(command, buffer)).to.deep.equal(expected);
        });
    }
});
