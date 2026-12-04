# MGU RPM Bridge

An iDrive 8 MGU Store tool that subscribes to vehicle telemetry and sends RPM,
speed, coolant and oil temperature, and accelerator position to a USB serial
bridge. The four SOME/IP subscriptions use event notifications. The feeder
uses the head unit's Node.js 8.16.2 and `/usr/lib/someip.node`.

## Build and test

Run `python3 store/build.py` from the repository. It writes the tool archive,
the schema 2 catalog, and its PNG to `store/out/`. Use `--out DIRECTORY` to build
into another directory. `store/catalog.json` is the catalog for this version.

Run `node mgu/mgu-rpm-feeder.test.js` with Node.js 8.16.2. The tests cover signal
decoding, serial rate limits and reconnects, draining a pending write, and
the feeder process's SIGTERM shutdown. The shutdown test substitutes the
head unit's native binding.

## Store source

The GitHub source is `Hcaepllams/mgu-rpm-bridge` on the `releases` channel. The
`v0.1.0` release holds `mgu-rpm-bridge-0.1.0.tgz`. The `catalog` release holds
`catalog.json` and `rpm-bridge.png`. Add the source through MGU Store after
these assets are available.

The catalog requires mgu-deploy 0.8.37 or newer. On the first installation,
restart the head unit when the Store asks so the recovery manager loads
the new service entry. If a manually started feeder already owns the serial
port, let it exit before the Store-managed service starts. Later updates
restart the running service after the recovery manager has loaded its entry.
MGU Store can remove the component.

The service runs as root and uses `/dev/ttyACM0` by default. Set
`RPM_BRIDGE_DEV` in the service environment if the device has a different
name. Subscription and device state changes are sent to the system journal.
On the tested head unit the journal is volatile. Telemetry samples are sent
to the serial device and are not logged continuously.

The four event definitions match the published interface schemas in the
[87 Arcade v0.2.6 tool package](https://github.com/Hcaepllams/-87arcade-id8-widget/releases/tag/v0.2.6).
