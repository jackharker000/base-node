# Raspberry Pi setup (committee-boat gateway)

The Pi is the internet gateway half of the base node. It reads decoded fixes from the
ESP32 over USB serial, stores them in an authoritative local SQLite database, and
store-and-forwards them to the cloud over a cellular/hotspot link — never losing or
duplicating data across dropouts.

## 1. OS image

- Raspberry Pi OS Lite (64-bit) on a Pi 3/4/5 (or Zero 2 W for a small rig).
- Install Node.js LTS (tested on Node 22), e.g. via [nodesource](https://github.com/nodesource/distributions)
  or `nvm`.
- Put the repo at `/home/pi/base-node` (clone or copy). The gateway needs the sibling
  `contracts/` directory present (it reads `contracts/schema.sql` at startup), so deploy
  the **whole repo**, not just `gateway/`.

```bash
cd /home/pi/base-node/gateway
npm ci          # or: npm install
npm run build   # compiles to dist/
```

## 2. Serial permissions

The ESP32's USB-UART enumerates as `/dev/ttyUSB0` (CP2102/CH340) or `/dev/ttyACM0`
(native USB). Grant the service user serial access instead of running as root:

```bash
sudo usermod -aG dialout pi
```

For a stable device path across reboots/replugs, add a udev rule keyed on the adapter's
serial (find it with `udevadm info -a -n /dev/ttyUSB0 | grep serial`):

```
# /etc/udev/rules.d/99-base-node.rules
SUBSYSTEM=="tty", ATTRS{idVendor}=="10c4", ATTRS{idProduct}=="ea60", SYMLINK+="ttyBASE"
```

Then set `SRT_SERIAL_DEVICE=/dev/ttyBASE`. The gateway sets the line discipline and baud
itself with `stty` on open, and **reconnects automatically** if the cable is bumped.

## 3. Configuration & secrets

Configuration is environment-only — nothing is hardcoded or committed. Copy the template
and fill it in:

```bash
sudo mkdir -p /etc/base-node
sudo cp /home/pi/base-node/gateway/.env.example /etc/base-node/gateway.env
sudo chmod 600 /etc/base-node/gateway.env   # protect the API key
sudo nano /etc/base-node/gateway.env
```

Set at least `SRT_CLOUD_URL` and `SRT_CLOUD_API_KEY`. The key is sent as a bearer token
and used to HMAC-sign each request body; **rotate** it by swapping the value here and
restarting the service. Leaving the cloud values blank runs the gateway fully locally —
fixes are still stored and queued, and forward as soon as you configure the cloud.

## 4. Autostart (systemd)

```bash
sudo cp /home/pi/base-node/gateway/systemd/base-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now base-gateway
journalctl -u base-gateway -f      # structured JSON logs
```

The unit restarts on crash and, on stop, sends `SIGTERM` so the gateway flushes its
forward queue before exiting (`TimeoutStopSec=25`). Anything not yet forwarded is safe in
the WAL database and resumes on next start.

Health check:

```bash
curl localhost:8080/health | jq
```

## 5. Connectivity: cellular / Cloudflare Tunnel (no inbound ports)

The base travels with the fleet, so it dials **out** — never accepts inbound connections.

- **Cellular / hotspot:** any USB LTE modem or a phone hotspot. The store-and-forward
  loop tolerates the link coming and going; a dropout only *delays* the cloud.
- **Cloudflare Tunnel (recommended):** run `cloudflared` so the Pi reaches the Cloudflare
  Worker over an outbound-only tunnel with no port-forwarding and no public inbound
  surface:

  ```bash
  cloudflared tunnel login
  cloudflared tunnel create base-node
  # route the gateway's outbound API calls through the tunnel; see Cloudflare docs
  sudo cloudflared service install
  ```

  The gateway authenticates to the Worker with the signed, rotatable API key over this
  outbound connection. No inbound ports are opened on the boat.

## 6. Optional local fallback API

Set `SRT_LOCAL_API=true` to expose, on the boat's own Wi-Fi hotspot (no internet needed):

- `GET http://<pi>:8090/api/fixes?since=<ms>&race=<id>` — recent fixes as JSON.
- `ws://<pi>:8090/ws` — live fix stream.

This is independent of cloud forwarding, so spectators on the committee boat can watch
even with no cell signal.

## 7. Storage

The SQLite DB (`SRT_DB_PATH`, default `./data/base.sqlite`) is the **authoritative**
record in WAL mode. Use a good-quality SD card or, better, a USB SSD for the `data/`
directory on long regattas. Back up `data/` between race days; the cloud is only a mirror.
