<img src="admin/bluetti-ble.png" alt="Logo" width="120" align="right" />

# ioBroker.bluetti-ble

[![NPM version](https://img.shields.io/npm/v/iobroker.bluetti-ble.svg)](https://www.npmjs.com/package/iobroker.bluetti-ble)
[![Downloads](https://img.shields.io/npm/dm/iobroker.bluetti-ble.svg)](https://www.npmjs.com/package/iobroker.bluetti-ble)
![Number of Installations](https://iobroker.live/badges/bluetti-ble-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/bluetti-ble-stable.svg)

[![NPM](https://nodei.co/npm/iobroker.bluetti-ble.png?downloads=true)](https://nodei.co/npm/iobroker.bluetti-ble/)

**Tests:** ![Test and Release](https://github.com/Garfonso/ioBroker.bluetti-ble/workflows/Test%20and%20Release/badge.svg)

> **Disclaimer:** This is an independent, community-developed adapter. It is
> **not** affiliated with, endorsed by, or supported by Bluetti / PowerOak.
> "Bluetti" and all related names and logos are trademarks of their respective
> owners and are used here only to describe device compatibility. Use at your
> own risk — the authors are not responsible for any damage to your devices.

## bluetti-ble adapter for ioBroker

> **Renamed:** this adapter was previously published as `bluetti-battery`
> (npm `iobroker.bluetti-battery`). It was renamed to `bluetti-ble` to avoid
> confusion with the separate cloud-based `bluetti` adapter. If you used
> `bluetti-battery`, install `bluetti-ble`, copy your settings (MAC address,
> device type, …) into the new instance, update scripts/visualizations from
> `bluetti-battery.0.*` to `bluetti-ble.0.*`, then remove the old adapter.

Monitor and control [Bluetti](https://www.bluettipower.com) power stations /
batteries over Bluetooth Low Energy (MODBUS-over-BLE). This is a
Node.js/TypeScript port of the protocol from
[bluetti_mqtt](https://github.com/warhammerkid/bluetti_mqtt), integrated directly
into ioBroker so no extra Python service or MQTT broker is required.

### Supported devices

One adapter instance talks to one device.

| Status | Devices |
|--------|---------|
| ✅ Confirmed on real hardware | `AC300`, `AC500` (incl. pack polling and controls) |
| ⚙️ Ported, needs a tester | `AC200M`, `AC200L`, `AC240`, `AC60`, `EP500`, `EP500P`, `EP600`, `EB3A` |
| 🧪 Experimental (fork maps / unverified) | `AC180`, `AC2A`, `AC70`, `Apex 300`, `V2` (encrypted) |

If your device is in the "needs a tester" or "experimental" row, please report
how it behaves — see [Testing & reporting](#testing--reporting).

### Testing & reporting

This adapter is young and most device profiles have not been verified on real
hardware. Reports are very welcome. Please open a
[Device report](../../issues/new?template=device_report.yml) issue with:

- your device model and the log line `Using device profile: ...`,
- which values/controls are correct, and which are wrong or missing,
- for wrong values, the value the adapter shows **and** the value in the Bluetti
  app (so scaling can be checked),
- debug-level logs (especially `MODBUS exception` / `rejected` warnings, and the
  handshake lines for encrypted `V2` devices).

### Encrypted (v2) devices

Newer Bluetti units use an encrypted BLE handshake (AES-CBC + ECDH). Select the
`V2` device type, or set **Encryption** to `on`, to enable it. This support is a
port of the [nhurman fork](https://github.com/nhurman/bluetti_mqtt) and is
**experimental**: the crypto primitives are unit-tested, but the full handshake
has not been verified against real hardware. Feedback welcome.

The **Apex 300** is a v2 device and auto-detects to the `V2` profile. The
generic V2 register map decodes the common values (state of charge, power,
AC/DC switches, battery voltage); Apex-specific registers are not mapped yet.
If the handshake completes (`Encrypted handshake complete` in the log), use the
`scanRange` tooling to help map the rest.

### Requirements

- **Node.js 22** or newer, **js-controller 6.0.11** or newer and **admin 7.8.23**
  or newer (the configuration uses JSON config).
- A Bluetooth Low Energy connection to the device, in one of two ways (see
  [Connection](#connection)):
  - **Direct:** a Linux host with **BlueZ** (the standard Linux Bluetooth stack).
    The adapter uses [`node-ble`](https://github.com/chrvadala/node-ble), which
    talks to BlueZ over D-Bus — it does **not** grab the HCI adapter exclusively,
    so it coexists with other BLE adapters and the system Bluetooth stack. The
    user running ioBroker needs D-Bus permission to use BlueZ; on permission
    errors add a D-Bus policy for the `iobroker` user (see the
    [node-ble setup notes](https://github.com/chrvadala/node-ble#provide-permissions)).
  - **Through the ble-gateway adapter:** no BlueZ access of its own, and the host
    does not even have to be the one with the Bluetooth controller.

### Configuration

| Setting | Description |
|---------|-------------|
| Connection | `Direct (BlueZ)` (default) or `Through the ble-gateway adapter` - see below. |
| ble-gateway instance | Which gateway instance to use, in gateway mode. |
| Bluetooth controller | Which controller to use in direct mode; automatic takes the first one BlueZ reports. |
| MAC address | Bluetooth MAC of the device, e.g. `AA:BB:CC:DD:EE:FF`. |
| Device type | `auto` detects from the advertised BLE name, or pick the model manually. |
| Polling interval | Seconds between reads (default 10). |
| Poll per-pack data | Also read per-pack cell voltages etc. (slower). |
| Encryption | `auto` follows the device profile; force `on`/`off` for newer encrypted units. |
| Allow writing to the device | `auto` (default), `on` or `off` - see below. |

States that map to writable MODBUS registers (e.g. `ac_output_on`,
`dc_output_on`, `ups_mode`) are created with write access; setting them sends a
`WriteSingleRegister` command to the device.

#### Connection

A Bluetooth controller can only hold a handful of links at once, and some
adapters take one over entirely. Two modes avoid fighting over it:

**Direct (default).** This instance opens the controller itself through BlueZ.
One instance handles one device, so several Bluetti units mean several
instances, each with its own link on the same controller. If the host has more
than one controller, pick which one to use — useful when another adapter already
has the first one. With js-controller 8 the choice is announced to the host's
registry of used resources, so other adapters leave that radio alone - and the
adapter warns when another instance already announced the same one, which the
controller list in the settings also marks.

**Through the [ble-gateway](https://github.com/ioBroker/ioBroker.ble-gateway)
adapter.** The gateway owns the controller and proxies the connection, so
several BLE adapters share one radio — and the controller does not have to sit
on this host at all: the gateway can reach the device through a remote radio.
Install and configure a `ble-gateway` instance first, then select it here. This
adapter then needs no BlueZ access of its own and announces no controller.

Which one to pick: if `bluetti-ble` is the only BLE adapter on the host, direct
mode is one moving part less. As soon as other BLE adapters compete for the
radio, or the device is out of range of this host, use the gateway.

Everything above the link — the MODBUS framing, the polling, the device profiles
and the encrypted v2 handshake — is the same in both modes, so switching is just
a setting.

#### Read-only / safe mode

The adapter never writes on its own; it only writes when you change a writable
state, when it selects a battery pack for per-pack polling (register 3006), or
when you send a `writeRegister` message. **Allow writing to the device**
controls all three:

| Mode | Behaviour |
|------|-----------|
| `auto` (default) | Writing is allowed for the verified profiles, but an **experimental** profile (`AC180`, `AC2A`, `AC70`, `Apex 300`, `V2`) stays **read-only**, because its registers are reverse-engineered and partly guessed. |
| `on` | Writing always allowed. With an experimental profile you get a warning. |
| `off` | Hard read-only safe mode: nothing is ever written. |

In read-only mode the writable states are created without write access,
`writeRegister` is refused, and per-pack polling is skipped (selecting a pack
needs a write). Reading - including `readRegisters` and `scanRange` - always
works, so you can map a new device safely before enabling any control.

### Finding undocumented registers / controls

Some app settings (e.g. the AC charge-current limit) are newer than the
register maps. The adapter exposes raw MODBUS access via `sendTo` so you can
discover them the same way the original `bluetti-discovery` tool does: dump a
register range, change the setting in the Bluetti app, dump again, and diff.

From the JavaScript adapter / a script (replace `0` with your instance):

```js
// Read specific registers
sendTo('bluetti-ble.0', 'readRegisters', { address: 3019, quantity: 1 }, console.log);

// Scan a range (readable registers only)
sendTo('bluetti-ble.0', 'scanRange', { start: 3000, end: 3120 }, console.log);

// Write a register to test a control (use with care)
sendTo('bluetti-ble.0', 'writeRegister', { address: 3019, value: 10 }, console.log);
```

Workflow to find a setting: `scanRange` the likely control area (around
`2200–2260` and `3000–3120` on AC/EP devices), note the values, change the
setting in the app, `scanRange` again, and look for the register whose value
matches the new setting. Then `writeRegister` to confirm it controls the
setting before it gets a named state.

### Messages for scripts and AI agents

`sendTo('bluetti-ble.0', 'help', {}, console.log)` answers with a description of
all messages and the most important states. The list `commands` in the answer
marks the ones that change something with `write: true`. It works without a
connected device.

## Changelog
<!--
	Placeholder for the next version (at the beginning of the line):
	### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**
* (Garfonso/Claude) the device can now be reached through the [ble-gateway](https://github.com/ioBroker/ioBroker.ble-gateway) adapter instead of a Bluetooth controller of this host, so several BLE adapters share one radio - and the radio does not even have to sit on this host. The new "Connection" setting switches between both; direct mode stays the default and is unchanged
* (Garfonso/Claude) direct mode can be pointed at a specific Bluetooth controller, which matters when another adapter already holds the first one
* (Garfonso/Claude) with js-controller 8 the adapter announces the Bluetooth controller it occupies, warns when another instance announced the same one, and marks those in the controller list of the settings
* (Garfonso/Claude) `bluetooth_connected` is no longer a writable switch. It reports whether a Bluetooth client is connected - which is the adapter itself - and was only writable because the whole register block is marked writable
* (Garfonso/Claude) a pack reading with an implausible pack number no longer creates a `packs.<n>` channel for a pack the device cannot have
* (Garfonso/Claude) added the message `help`: a description of all messages for AI agents (e.g. pi-agent) and script authors, declared with `common.supportedMessages.help`
* (Garfonso/Claude) the debug message about a retried command now names the registers and how much of the reply arrived
* (Garfonso/Claude) after a lost connection the adapter closes the old one before it reconnects. In direct mode, every loss left a D-Bus connection behind, and the next loss was reported once more for each of them
* (Garfonso/Claude) losing the connection in the middle of a poll no longer leads to polling twice per interval after the reconnect
* (Garfonso/Claude) direct mode stops the Bluetooth discovery once the device is connected. Before, the controller kept scanning next to the open connection for as long as the adapter ran
* (Garfonso/Claude) replies that arrive shifted are now recognized. An AC300 sometimes holds back the last byte of a reply and sends it in front of the next one; that cost ten seconds each time and could fail a whole polling cycle. An incomplete reply is now also retried after one second instead of five
* (Garfonso/Claude) the message `writeRegister` now answers with an `error` when the device rejects the write; before, it answered `ok: true` for every rejection
* (Garfonso/Claude) removed an unused translation key from the settings dialog

### 0.2.4 (2026-12-14)
* (Garfonso/Claude) V2 and APEX 300 now get the `ac_output_on` and `dc_output_on` states. Their values were computed but thrown away, because no object existed for them - so the AC and DC output were missing both as a reading and as a switch
* (Garfonso/Claude) the polling interval is now limited in code to the 2 to 3600 seconds the settings dialog offers, and a corrected value is logged
* (Garfonso/Claude) added a link to the manufacturer in the README, reworded the Portuguese, Dutch and French adapter title and gave the npm package a real description

### 0.2.3 (2026-10-22)
* (Garfonso/Claude) a failing D-Bus connection to BlueZ no longer crashes the adapter process. The bus error is logged and handled like a disconnected device, so the adapter reconnects instead of dying - which in compact mode would have taken down the js-controller with every other adapter in it.
* (Garfonso/Claude) switched to a maintained `node-ble` fork, which no longer pulls in an ancient nested `node-gyp` 7. That version cannot build with Python 3.12 or newer and broke `iobroker rebuild` on systems with a current node-gyp, which users previously had to work around with a manual `overrides` entry. The dependency tree shrinks from 122 to 17 packages and no longer contains the deprecated `request`.

### 0.2.2 (2026-10-12)
* (Garfonso/Claude) added the missing `packs` folder object, so every segment of a pack state id has its own object
* (Garfonso/Claude) corrected the state roles: writable states no longer carry a read-only `value.*` role, the charge window uses `level.battery.min`/`level.battery.max` and the energy counter `value.energy.produced`

### 0.2.1 (2026-10-11)
* (Garfonso/Claude) fixed that an unacknowledged write to a read-only pack state could send a register write to the device
* (Garfonso/Claude) updated `@iobroker/adapter-core` to 3.4.3
* (ioBroker-Bot) Adapter requires admin >= 7.8.23 now.

### 0.2.0 (2026-10-09)
* (Garfonso/Claude) renamed adapter from `bluetti-battery` to `bluetti-ble` to distinguish it from the cloud-based `bluetti` adapter
* (Garfonso/Claude) added a read-only / safe mode: experimental device profiles are no longer written to by default

[Older changelogs can be found there](CHANGELOG_OLD.md)

## License
MIT License

Copyright (c) 2026-2027 Garfonso <garfonso@mobo.info>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.