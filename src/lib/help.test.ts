import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDevice, SUPPORTED_TYPES } from './devices';
import { COMMANDS, HELP } from './help';

/** The commands `onMessage` of main.ts compares with, as `case '...'` or `command === '...'`. */
function commandsOfMain(): string[] {
    const source = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');
    const start = source.indexOf('private async onMessage(');
    const end = source.indexOf('\n    }\n', start);
    expect(start, 'onMessage found').to.be.greaterThan(0);
    return [...source.slice(start, end).matchAll(/(?:case |command === )'([^']+)'/g)].map(m => m[1]);
}

describe('help message', () => {
    it('lists exactly the commands onMessage answers', () => {
        expect(COMMANDS.map(c => c.command).sort()).to.deep.equal(commandsOfMain().sort());
    });

    it('describes every command', () => {
        for (const { command } of COMMANDS) {
            expect(HELP, command).to.match(new RegExp(`^- ${command}\\b`, 'm'));
        }
    });

    it('names only states that a device profile has', () => {
        const known = new Set(
            SUPPORTED_TYPES.flatMap(type => buildDevice(type)?.struct.fields.map(field => field.name) ?? []),
        );
        const states = HELP.slice(HELP.indexOf('\nStates ('));
        const named = states.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
        expect(named).to.include('ac_output_on');
        for (const name of named) {
            expect(known.has(name), name).to.equal(true);
        }
    });

    it('keeps the lines short', () => {
        for (const line of HELP.split('\n')) {
            expect(line.length, line).to.be.at.most(120);
        }
    });
});
