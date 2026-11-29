# 📟 Telenot Bridge

![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)
![Version](https://img.shields.io/badge/version-0.1.0-blue)
![Node.js CI](https://img.shields.io/badge/build-passing-brightgreen.svg)
![Documentation](https://img.shields.io/badge/docs-passing-brightgreen)
![Coverage](https://img.shields.io/badge/coverage-99%25-brightgreen.svg)
[![Known Vulnerabilities](https://snyk.io/test/github/carhensi/telenot-bridge/badge.svg)](https://snyk.io/test/github/carhensi/telenot)
![CI](https://github.com/carhensi/telenot-bridge/actions/workflows/ci.yml/badge.svg)
![CodeQL Analysis](https://github.com/carhensi/telenot-bridge/actions/workflows/codeql-analysis.yml/badge.svg)
![Docker Publish](https://github.com/carhensi/telenot-bridge/actions/workflows/docker-publish.yml/badge.svg)

## 🔒 Integrate Telenot Alarm System with HomeAssistant and HomeKit

This Node.js application serves as a bridge between the **Telenot Complex 400H** alarm system, **Home Assistant**, and **HomeKit**. It enables seamless integration, providing enhanced control and monitoring of your security system. Additionally, it supports a virtual `arm_night` mode, ideal for advanced automations. Devices in Home Assistant are automatically configured with appropriate vendor and sensor icons for a polished experience. Communication with the Telenot alarm system is facilitated via its existing RS232 interface.

Compared to the official Interface KNX 400 IP, this solution is significantly more cost-effective but does not provide the same level of robustness, features and is not VdS certified.

**Note:** The RS-232 port of the Telenot system must be configured for **GMS output** (consult your installer).

---

## 🚀 Features

- 🏝️ **Arm Away** (`arm_away`)
- 🏡 **Arm Home** (`arm_home`)
- 🌙 **Arm Night** (`arm_night`) - *Virtual Mode for customized automations*
- 🏠 **HomeAssistant Discovery** - Automatically discover sensors and devices
- 📡 **MQTT Integration** - Communicate over MQTT for real-time updates
- 🛡️ **Secure Communication** - Handles secure connections with your alarm system
- 📖 **Detailed Logging** - Customizable logging levels for easier debugging
- ✅ **High Test Coverage** - Jest tests with over 99% coverage ensure reliability

---

## 🔧 Hardware Requirement

You have three options to connect to your Telenot alarm system's RS232 port:

### Option A: Direct serial connection (local tty device)

- Connect the Telenot RS232 port directly to your server's serial port (e.g., `/dev/ttyS0` or `/dev/ttyUSB0`)
- Requires a straight-through RS-232 cable or USB-to-RS232 adapter
- Set `SERIAL_TTY_PATH=/dev/ttyS0` in your `.env` file
- See [Serial device setup](#serial-device-setup-udev--docker-compose) section below

### Option B: RS232-to-Ethernet TCP/IP converter

- USR-TCP232-302 Tiny (or similar RS232-to-Ethernet module)
- Configure the module: 9600 bps, 8-bit, no parity, 1 stop bit
- Set `TELNETHOST` and `TELNETPORT` in your `.env` file

### Option C: socat TCP bridge

- Use `socat` to create a TCP server from a local serial device
- Set `TELNETHOST` and `TELNETPORT` in your `.env` file

```sh
USB_SERIAL_DEVICE=/dev/ttyS0
LISTENPORT=12055
socat TCP-L:${LISTENPORT},reuseaddr,fork,sndbuf=8192,rcvbuf=8192,cork ${USB_SERIAL_DEVICE},b9600,raw,echo=0
```

## 🔧 Configuration

- Rename .env.example to .env:

```bash
cp -r config-example config
cp .env.example .env
```

- Edit the .env file with your configuration:

```bash
# MQTT Configuration
MQTTHOST=mqtt://your_mqtt_broker
MQTTPORT=1883
MQTTUSER="your_mqtt_username"
MQTTPASSWORD="your_mqtt_password"

# Transport Configuration (choose one)
# Option A: TCP converter (telnet-style)
TELNETHOST=your_telenot_ip
TELNETPORT=your_telenot_port

# Option B: local serial device
SERIAL_TTY_PATH=/dev/ttyUSB0
SERIAL_BAUDRATE=9600

# Other configurations...
```

- Configure your sensors in `src/config/`:
  - See [Configuration Guide](src/config-example/README.md) for detailed instructions
  - Includes device type mapping, Telenot terminology, and troubleshooting

## Serial device setup (udev + docker-compose)

If you choose a local serial device (set `SERIAL_TTY_PATH`), follow these steps to give the container safe access to the device `/dev/ttyS0`.

1. Create a host group and a udev rule so the device is owned by that group with rw permissions:

```bash
# create group
sudo groupadd telenot

# create udev rule (owner group `telenot`, mode 0660)
echo 'KERNEL=="ttyS0", GROUP="telenot", MODE="0660"' | sudo tee /etc/udev/rules.d/99-telenot-tty.rules

# reload rules and trigger
sudo udevadm control --reload-rules
sudo udevadm trigger --type=devices --action=change /dev/ttyS0

# add your host user to the group (log out/in afterwards)
sudo usermod -aG telenot $USER

# verify
ls -l /dev/ttyS0
```

2. Map the device into the container and add the host group to the container process in `docker-compose.yaml`:

```yaml
services:
   telenot:
      devices:
         - /dev/ttyS0:/dev/ttyS0
      group_add:
         - telenot
      environment:
         - SERIAL_TTY_PATH=/dev/ttyS0
         - SERIAL_BAUDRATE=9600
```

**Notes:**

- Using `group_add` lets the container process access the device without running as root.
- Alternatively, create the same `telenot` group inside the image (matching the GID) and run the container user in that group.
- Avoid `MODE="0666"` or `privileged: true` in production for security reasons.
- The socat bridge is useful for testing or when you need network-based access to a local serial port.

## 🏃‍♂️ Usage

Start with running the ready to use container:

```bash
docker run -i -t \
   --env-file=.env \
   -v $(pwd)/logs:/usr/src/app/logs \
   -v $(pwd)/locations:/usr/src/app/config/locations \
   ghcr.io/carhensi/telenot-bridge:latest
```

## 📡 HomeAssistant Integration

Ensure that `HOMEASSISTANT_AUTODISCOVERY` is set to true in your `.env` file to enable automatic discovery of your Telenot sensors in HomeAssistant.

## 📦 Development

```bash
# Clone the repository
git clone https://github.com/carhensi/telenot-bridge.git

# Navigate into the directory
cd telenot-bridge

# Install dependencies
yarn install

```

## 🧪 Testing

The project includes Jest tests with excellent coverage (>99%). To run the tests:

`yarn test`

For coverage report:

`yarn test:coverage`

## 🤝 Contributing

Contributions are welcome! Please open an issue or submit a pull request.

## 🙏 Acknowledgements

- [Michel Munzert](https://github.com/michelde) for the initial application that inspired this project.
- Telenot for their robust alarm systems.
- HomeAssistant community for making smart home integration accessible.

## 📄 License

This project is licensed under the ISC License.

## 📞 Support

For any questions or support, please open an issue on GitHub.

✨ Enjoy

Panel availability uses the existing `<publishTopic>/status` topic and MQTT offline
last will. A broker connection alone reports `offline`; only a complete frame with
valid length, checksum and terminator makes it `online`. Transport loss or no valid
panel traffic for `Connection.panelTrafficTimeoutMs` (default 60000 ms) reports
`offline`. This is a configurable inactivity threshold, not a guaranteed protocol
heartbeat interval: choose a value above the longest normal interval observed for
your panel. No polling or new status requests are sent. Broker connectivity remains
separate internally; reconnecting the broker does not renew panel freshness.

Alarm state is unknown on startup and is not published as disarmed. System state
telegrams provide authoritative state, including virtual night mode. To derive
alarm state from configured sensors, add `alarmState: 'armed_home'`,
`alarmState: 'armed_away'` or `alarmState: 'disarmed'` to the corresponding position
(as in the example), or set `Telenot.alarmStateTopics` with those keys and your
sensor topics. Topics are never inferred from a fixed installation path. Disarmed
requires an observed disarmed signal or both arming sensors observed OFF. Aggregate
state now uses the same lowercase `disarmed`, `armed_home`, `armed_away` payloads
as system state telegrams; consumers of the former uppercase aggregate responses
must accept these existing system state values. Sensor JSON payloads are unchanged.

MQTT publication does not block panel acknowledgements. Retained current states
coalesce to the latest value per topic while a write is in flight; intermediate
pending values are not an event history. Snapshot work is serialized and coalesced
by content area. The validated frame queue holds at most 128 frames, pauses the
transport at half capacity, and requests transport recovery on overflow instead
of silently acknowledging discarded frames. MQTT startup fails on the first
connection failure; after startup, mqtt.js alone owns automatic broker reconnects.

Shutdown stops panel work, transport retries and the availability watchdog, closes
the serial/TCP handle, and explicitly publishes retained `offline` before graceful
MQTT disconnect. An unavailable broker or stalled shutdown callback falls back to
forced MQTT close after five seconds. TCP recovery also retains its data callbacks
and retries on one timer, disposing the previous socket before creating another.

Serial recovery retries the configured device path indefinitely. USB replugging
can change that path; use a stable device identity where available. A Docker
container's device mapping may still refer to a removed device after replugging;
the bridge cannot repair the host/container mapping and the container may need to
be recreated. No hardware or private installation configuration is needed for the
test suite: Jest uses the public example configuration.

## Native complex 400 discovery (opt-in)

Set `NATIVE_DISCOVERY=true` to discover occupancy, panel names and current state
without static sensor addresses. Existing legacy sensors, topics, Home Assistant
configuration, controls and virtual night mode remain supported. `DISCOVER` and
`HOMEASSISTANT_AUTODISCOVERY` retain their existing meanings.

See [Native discovery](NATIVE-DISCOVERY.md) for the MQTT contract, migration,
retained cleanup coverage requirements and hardware verification limits. New
native-only installations can use
[`native-config.mjs`](src/config-example/native-config.mjs); existing installations
can keep their current configuration during migration.

Native discovery now also provides primitive MQTT fields for ioBroker alongside
JSON. See the [scalar topic contract](NATIVE-DISCOVERY.md#f17-iobroker-scalar-topics)
and the pending [hardware checklist and concise diagnostics](HARDWARE-CHECKLIST.md).


With native discovery active, the [AP13 German readable projection](READABLE-MQTT.md)
is always emitted under `<publishTopic>/native/Lesbar`, without another flag.
It adds names-first `Meldegruppen`, `Meldebereiche`, `Sicherungsbereiche`, `Ausgänge`
and distinct final `Unbenannt` paths alongside technical JSON/scalars. Leaves use
ON/OFF/UNKNOWN; consumers must also honor the existing global availability topic.
