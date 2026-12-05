---
name: wmbox-ops
description: Operate the Turbo-X WonderMedia TV03M box running Debian bullseye — SSH access, offline rootfs provisioning via usbipd/WSL, Android-kernel legacy gotchas (paranoid network, no RTC), the health-checker service, and hardware facts. Use when working with "the wmbox", "turbo-x box", "wondermedia box", "tv03m", or provisioning/maintaining its Debian system.
---

# wmbox (Turbo-X WonderMedia TV03M) — ops playbook

## Identity & access

| | |
|---|---|
| Board | TV03M V2 2014.3.19, WonderMedia WM8950-class SoC, 2× Cortex-A9, 865MB RAM |
| Kernel | 3.4.5+ SMP PREEMPT armv7l (stock Android kernel, no rebuild) |
| OS | Debian 11 bullseye armhf, sysvinit — rootfs on USB stick (sda2 ext4) |
| Boot chain | NAND mtd6 bootimg → kernel+initramfs → finds `/dev/sda2` → switch_root |
| IP | `192.168.1.70` on COSMOTE1 wifi (wlan0, MAC `e0:b2:f1:4b:be:9a`) |
| SSH | `ssh tbaltzakis@192.168.1.70` / `themis` (sudo same pass; root pw `tvbox`) |
| SSH helper | `python scripts/box_ssh.py "<cmd>"` from the WS — paramiko one-liner |

## Android-kernel legacy — READ before debugging userspace

The stock kernel carries Android-isms that look like broken networking but aren't:

- **CONFIG_ANDROID_PARANOID_NETWORK**: only processes in group `inet` (gid 3003) can create sockets. Symptoms: `socket: Permission denied` as user, works as root. Fix already applied: `groupadd -g 3003 inet` + users added. **Add any new service user to inet** or it can't network.
- **apt sandbox drops supplementary groups** → `_apt` can't resolve even in inet. Fix applied: `APT::Sandbox::User "root"` in `/etc/apt/apt.conf.d/99sandbox-root`.
- **No RTC**: clock boots ~24y in the past → apt "Release file not valid yet". ntpsec installed+enabled, self-corrects seconds after wifi is up.
- **IPv6 resolves but has no transit** — python urllib probes flake (no happy-eyeballs); curl is fine. Force IPv4 in python network code.
- **Hard power-cycles dirty the rootfs** — fsck auto-fixes at boot (harmless noise in boot log).

## Hardware facts

- Ethernet **built into kernel** (eth0 works — proven by dhclient; no module needed). The empty .ko pack slots prove built-in status for net/sound/USB-host/SD.
- WiFi = RTL8192CU, driver `8192cu.ko` — loads via `/etc/modules`. vermagic must match `3.4.5+` exactly.
- **Module dir MUST be `/lib/modules/3.4.5+`** (the plus!). Installed as `3.4.5-default` originally = modprobe misses everything.
- Has S/PDIF optical audio, SD slot (SD0 enabled), USB host ports.
- kernel 3.4 is too old for Docker/systemd/bpf/seccomp — don't attempt.

## Offline rootfs provisioning (the reliable path)

Stick round-trips WS↔box. On WS:

1. `usbipd list` → find `058f:6387` busid (usually 1-1) — **stick enumerates flaky on Windows, reseat if invisible; this is normal**
2. `usbipd attach --wsl --busid 1-1` → appears in WSL as `/dev/sdX` with `BOOT`(vfat)+`rootfs`(ext4)
3. mount as root: `wsl -d Ubuntu-24.04 -u root` — sudo inside WSL hangs on password, use `-u root` directly
4. edit, `sync && umount`, `usbipd detach --busid 1-1` optional
5. ext4 must NOT have `metadata_csum` (kernel 3.4 rejects, error 400) — `tune2fs -O ^metadata_csum` after any reformat
6. qemu chroot works: copy `/usr/bin/qemu-arm-static` into rootfs, bind-mount proc/sys/dev, `chroot /mnt/rf /usr/bin/qemu-arm-static /bin/bash` — apt works inside (slow)

## Health-checker service (deployed)

- `/opt/wmbox-health/` — `healthcheck.py` v2 + `config.json` (600 perms, holds Telegram token)
- cron.d `wmbox-health` runs every 5min as tbaltzakis
- Design: 2 consecutive probe failures before DOWN alert, retry×2 per probe, recovery alerts, local-connectivity gate (gateway+internet pings) so wifi outages don't spam target flaps
- Telegram creds pulled from `~/cu130-slim/.env` (`TELEGRAM_BOT_TOKEN`, `TG_CHAT_ID`) — same bot as rest of infra
- Logs: `/opt/wmbox-health/healthcheck.log` (self-truncates at 200KB)
- Targets in config.json — edit via sftp or ssh

## Serial console (emergency only — SSH is primary)

- UCC33 pinout top→bottom: **GND / TX / RX / 3V3(square pad, NEVER connect)** — inverted vs first guess, verified by silkscreen
- 115200 8N1, 3.3V logic — but CP2102N can't read the marginal WM levels; ESP32 GPIO can (see esp32-serial-bridge skill)
- Press-fit duponts are receive-only quality — interactive typing needs solder
- getty login on ttyS0 works: root/tvbox

## Files

- repo: `C:\Users\tbaltzakis\repos\tvbox-linux-hacks` — README §2.5-2.8 = full victory documentation
- `scripts/box_ssh.py` — paramiko exec helper (copy of C:\Users\tbaltzakis\tmp\box_ssh.py)
