---
name: esp32-serial-bridge
description: Operate the ESP32-S3-DevKitC-1 as a wireless/wired serial bridge for TV-box UART consoles — WiFi TCP bridge appliance (boot.py), MicroPython flashing, mpremote/pyserial management, recovery from a blocking boot.py, and why the ESP32 GPIO reads WonderMedia UART levels that CP2102N passthrough cannot. Use when connecting to UART consoles, the Cosmote box unlock, or "esp32 bridge" / "serial bridge" tasks.
---

# ESP32-S3 serial bridge — ops playbook

## What it is now (2026-12-05 state)

ESP32-S3-DevKitC-1 flashed with **MicroPython v1.29.0**, running `boot.py` as a WiFi serial bridge appliance:

- Joins COSMOTE1 wifi on boot → IP `192.168.1.160` (DHCP, may vary)
- **Serial console over LAN: `nc 192.168.1.160 8023`** or telnet — raw bidirectional UART1
- UART1 pins: **rx=GPIO1 (target TX), tx=GPIO2 (target RX)** — connect target GND to ESP32 GND
- USB REPL stays available concurrently (bridge is a background `_thread`)
- `boot.py` source: repo `tvbox-linux-hacks/wmbox/esp32-serial-bridge/boot.py` + scripts copy

## Critical hardware facts

- **Use the `UART` USB-C port for PC connection** (CP2102N, COM3) — the `USB` port is native S3 USB, different beast
- **CP2102N passthrough CANNOT read WonderMedia UART levels** — loopback self-test passes but box output is sparse `00`-noise; the WM TX drive is marginal for the CP210x input threshold. ESP32 GPIO reads it perfectly — this is why we run MicroPython instead of the EN→GND passthrough trick
- Bit-timing histogram method confirms exact baud when unknown: `probe_hist.py` — pulses cluster at integer multiples of the bit period (115200 = 8.6µs ladder)
- Target wiring: only TX/RX/GND — never connect a voltage pad. Press-fit duponts in bare holes are receive-only quality; noise floods interactive typing (crosstalk+floating). Solder for real interactive use.

## Management

- mpremote: `uvx mpremote connect COM3 exec/run/cp/fs` — works ONLY when the main thread is at REPL
- **boot.py blocking-loop trap**: a boot.py with a top-level infinite loop kills REPL access; mpremote's raw-repl entry can't crack it. Recovery: pyserial — open COM3, write `\x03` (ctrl+c) ×6 with 0.3-0.4s gaps, verify `>>>` with `print(1+1)`, then paste-mode (`\x05` … `\x04`) a hex-encoded file write. Always architect boot.py with the worker in `_thread` so the main thread exits to REPL.
- pyserial needed on WS: `pip install pyserial`
- reflash MicroPython: esptool `write-flash 0x0 esp32s3-micropython.bin` — remove any RST→GND jumper first (it holds the chip in reset = "No serial data received")

## Verification snippets

```
# TCP bridge alive?
python -c "import socket; s=socket.create_connection(('192.168.1.160',8023),timeout=4); print('OK'); s.close()"

# REPL alive?
python -c "import serial,time; s=serial.Serial('COM3',115200,timeout=1); s.write(b'print(2+2)\r\n'); time.sleep(1); print(repr(s.read(300)))"
```

## Files (scripts/)

- `boot.py` — the appliance image (edit SSID/PASS before deploying elsewhere)
- `wb.py` — REPL-side persistent bridge module (import once, `wb.cmd()`)
- `watch_boot.py` — power-cycle-synchronized boot-log capturer → cap.txt
- `probe_uart.py` / `probe_hist.py` — wiring proof + baud measurement
