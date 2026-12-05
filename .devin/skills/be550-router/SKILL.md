# TP-Link Archer BE550 (BE9300) home router

Home router at `192.168.1.1`, gateway for the whole LAN + both cameras. Accessed via web UI.

## Specs (Archer BE550 / BE9300, Wi-Fi 7)

- Tri-band: 6 GHz 5760 Mbps, 5 GHz 2880 Mbps, **2.4 GHz 574 Mbps** (legacy IoT devices live here)
- 6× internal antennas, MLO, EasyMesh-compatible, WPA3
- Ports: 1× 2.5G WAN + 4× 2.5G LAN + USB 3.0
- Web UI: `http://192.168.1.1/webpages/` — JS SPA, password-only login (admin user implied)

## Admin access

- Password: `TH!123789th!` (same as NC220 cam creds — user reused)
- Login via **playwright browser only** — TP-Link encrypts the password client-side; curl/scripts can't log in. Flow: navigate → fill `input[type=password]` → click "LOG IN" → SPA hash routes (`#/dhcpServer`, `#/wirelessBasic`).

## Camera-relevant settings applied (2026-11-09)

For the NC220 flapping problem (drops off LAN for minutes at a time):

- 2.4 GHz channel: **fixed ch 6** (was Auto) — Auto channel-hopping contributed to drops
- 2.4 GHz width: **20 MHz** (was 20/40) — better range at edge of coverage
- **Smart Connect disabled** — band steering was pushing/dropping the legacy 2.4 GHz IoT client
- **DHCP reservations**: `60:E3:27:80:05:71` → `192.168.1.42` (NC220), `B0:C5:54:4A:E6:8E` → `192.168.1.189` (D-Link)

## Automation notes

- Client list visible in Network Map → Clients (shows MAC, IP, band, Kbps).
- DHCP page: `#/dhcpServer` → Address Reservation → Add → fill MAC + IP text inputs → SAVE.
- Wireless page: `#/wirelessBasic` → "2.4 GHz / 5 GHz Advanced Settings" expands channel/width dropdowns (li[role=option] lists).
- Router runs EasyMesh — 1 mesh node online; moving it nearer the garage is the physical fix if flapping persists.
- Do NOT run frequent logins — router throttles auth. Reuse the logged-in session.

## Watch out

- Smart Connect OFF means bands have separate names only if the SSIDs differ — check devices still connected after toggle.
- If camera still flaps after these settings: physical (signal/power), not config. Consider IoT SSID or extender near garage.

## SPA form automation gotcha (verified 2026-12-05)

- **Synthetic input events do NOT register in the Vue model** — `el.value=...` + dispatchEvent('input') fills the DOM but SAVE silently no-ops (form stays open, no error, nothing saved).
- **Must use real keystrokes**: focus the input via evaluate (`el.focus()`), then `browser_press_key` per character. Trusted key events update the Vue model.
- MAC input = 6 segmented `input.su-mac-input__partition` fields with **auto-advance after 2 chars** — focus the first, type all 12 hex chars in one stream.
- Address-Reservation form has **no device-name input** (name auto-derives from DHCP hostname). Inputs are only: 6 MAC partitions + 1 IP textbox. Beware indexing `input.su-input__content` — the main DHCP form's fields (pool/gateway/DNS) are in the same DOM and will eat misindexed writes (we clobbered Secondary DNS once — CANCEL restored it; never hit the main form's SAVE).
- wmbox reservation added: `E0-B2-F1-4B-BE-9A` → `192.168.1.70` (Turbo-X WonderMedia box, Debian wifi).
