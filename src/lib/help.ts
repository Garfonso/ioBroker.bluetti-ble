/**
 * The answer to the message `help`, for AI agents and script authors.
 * Format: https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/adapterhelp.md
 *
 * Has to match `onMessage` in main.ts - help.test.ts compares the two.
 */

/** Every command `onMessage` answers; `write` = it has an effect on the device. */
export const COMMANDS: { command: string; write: boolean }[] = [
    { command: 'help', write: false },
    { command: 'readRegisters', write: false },
    { command: 'scanRange', write: false },
    { command: 'writeRegister', write: true },
    { command: 'listControllers', write: false },
];

export const HELP = `ioBroker.bluetti-ble: reads and controls one Bluetti power station per instance over Bluetooth, without
the cloud. An agent reads the measurements and switches the outputs through the states; the commands below are raw
register access for finding settings that have no state yet.

Commands (sendTo bluetti-ble.0):
- help {}: this text; answer {help, commands}; also works while the device is offline
- readRegisters {address, quantity?}: reads quantity (number, default 1) MODBUS holding registers from address
  (number); answer {address, quantity, values: [raw unsigned 16 bit numbers]}
- scanRange {start, end?}: reads all registers from start to end (numbers, end default start) and leaves out the ones
  the device refuses; answer {start, end, registers: {<address>: value}}; slow for large ranges
- writeRegister {address, value}: writes one raw register (numbers); answer {ok: true, address, value} if the device
  accepted it, {error, address, value} if it rejected it. The device may need a moment to apply the value: check with
  readRegisters. Refused in read-only mode
- listControllers: for the settings, not for agents
Failure: {error: text}, e.g. "not connected to a device".

States (bluetti-ble.0.*), which ones exist depends on the model:
- info.connection: true while the device answers. If it is false, the other values are old
- total_battery_percent; dc_input_power (solar), ac_input_power (grid), ac_output_power, dc_output_power in W
- ac_output_on, dc_output_on: the outputs, true/false
- ups_mode, grid_charge_on, battery_range_start, battery_range_end, max_grid_charge_current, charging_mode and other
  settings of the device, the allowed values are in common.states, common.min and common.max
- packs.<n>.*: the single battery packs, if their polling is enabled in the settings
To control the device write a state with ack: false. It is confirmed with ack: true when the device took the value. Only
states with common.write: true can be written; in read-only mode there are none.

How to talk to the user:
- Prefer the states. Use writeRegister only if the user asks for that register and value: a wrong one can change
  settings of the device that nobody expects.
- Ask before switching off ac_output_on or dc_output_on or writing power_off: everything connected loses its power.
  After power_off the device may be out of reach until somebody switches it on by hand.
- Do not offer to charge or discharge with a given power: the adapter has no control for that.`;
