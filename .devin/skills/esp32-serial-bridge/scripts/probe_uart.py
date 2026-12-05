import time

from machine import UART, Pin

p = Pin(1, Pin.IN)
print("waiting for UNPLUG...")
t = time.ticks_ms()
while p.value() == 1:
    if time.ticks_diff(time.ticks_ms(), t) > 120000:
        raise Exception("timeout1")
print("DROPPED - replug!")
t = time.ticks_ms()
while p.value() == 0:
    if time.ticks_diff(time.ticks_ms(), t) > 120000:
        raise Exception("timeout2")
print("UP - UART1@115200 listening 8s...")
u = UART(1, 115200, rx=1)
u.init(115200, bits=8, parity=None, stop=1, rx=1, timeout=0)
buf = bytearray()
t0 = time.ticks_ms()
while time.ticks_diff(time.ticks_ms(), t0) < 8000:
    r = u.read()
    if r:
        buf += r
print("got", len(buf), "bytes")
print("hex:", buf.hex())
try:
    print("ascii:", bytes(buf).decode("utf8", "replace"))
except Exception as e:
    print("decode err", e)
