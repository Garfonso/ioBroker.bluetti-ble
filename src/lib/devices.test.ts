import { expect } from 'chai';
import { buildDevice, coveredNames, resolvePackIndex, SUPPORTED_TYPES } from './devices';
import type { FieldValue } from './fields';

/*
 * States only exist for fields that a polling command actually reads
 * (coveredNames) or that a profile declares in derivedFields. A field that is
 * neither gets no object, and a setState against a missing object is silently
 * dropped - which is how the v2 AC/DC switches went unnoticed.
 */
describe('device field coverage', () => {
    it('gives every writable field a state', () => {
        for (const type of SUPPORTED_TYPES) {
            const device = buildDevice(type)!;
            const covered = coveredNames(device, device.pollingCommands);
            const derived = device.derivedFields ?? [];
            for (const field of device.struct.fields) {
                if (!field.writable) {
                    continue;
                }
                const hasState = covered.has(field.name) || derived.includes(field.name);
                expect(hasState, `${type}.${field.name} is writable but gets no state`).to.equal(true);
            }
        }
    });

    it('gives every field postParse fills in a state', () => {
        for (const type of SUPPORTED_TYPES) {
            const device = buildDevice(type)!;
            if (!device.postParse) {
                continue;
            }
            // All bits set, so a bitfield hook emits everything it knows.
            const parsed: Record<string, FieldValue> = { ctrl_status: 0xffff };
            device.postParse(parsed);
            const covered = coveredNames(device, device.pollingCommands);
            const derived = device.derivedFields ?? [];
            for (const name of Object.keys(parsed)) {
                const hasState = covered.has(name) || derived.includes(name);
                expect(hasState, `${type}.${name} is written by postParse but gets no state`).to.equal(true);
            }
        }
    });

    it('declares only derived fields that the struct knows and polling misses', () => {
        for (const type of SUPPORTED_TYPES) {
            const device = buildDevice(type)!;
            const covered = coveredNames(device, device.pollingCommands);
            for (const name of device.derivedFields ?? []) {
                expect(
                    device.struct.fields.some(f => f.name === name),
                    `${type}.${name} is declared derived but missing from the struct`,
                ).to.equal(true);
                // Otherwise the entry is dead weight.
                expect(covered.has(name), `${type}.${name} is polled, so it need not be derived`).to.equal(false);
            }
        }
    });

    it('derives the AC and DC output switches on the v2 profiles', () => {
        for (const type of ['V2', 'APEX300']) {
            const device = buildDevice(type)!;
            expect(device.derivedFields, type).to.deep.equal(['ac_output_on', 'dc_output_on']);
        }
    });
});

describe('resolvePackIndex', () => {
    /*
     * Packs report their own number so a single pack in any slot lands in the
     * right channel, but the reading has to stay inside what the profile allows:
     * objects are only ever created, never removed, so one bad value would leave
     * a channel behind for good.
     */
    it('takes the number the pack reported', () => {
        expect(resolvePackIndex(3, 1, 4)).to.equal(3);
    });

    it('accepts the first and the last possible pack', () => {
        expect(resolvePackIndex(1, 2, 4)).to.equal(1);
        expect(resolvePackIndex(4, 2, 4)).to.equal(4);
    });

    it('falls back to the polled index when the reading is out of range', () => {
        expect(resolvePackIndex(9999, 2, 4)).to.equal(2);
        expect(resolvePackIndex(5, 1, 4)).to.equal(1);
        expect(resolvePackIndex(0, 1, 4)).to.equal(1);
        expect(resolvePackIndex(-1, 3, 4)).to.equal(3);
    });

    it('falls back when the register was not read or is not a whole number', () => {
        expect(resolvePackIndex(undefined, 2, 4)).to.equal(2);
        expect(resolvePackIndex('2', 2, 4)).to.equal(2);
        expect(resolvePackIndex(2.5, 1, 4)).to.equal(1);
    });

    it('allows only pack 1 on a device without expansion packs', () => {
        expect(resolvePackIndex(1, 1, 1)).to.equal(1);
        expect(resolvePackIndex(2, 1, 1)).to.equal(1);
    });
});
