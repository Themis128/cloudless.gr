import time

from machine import UART, Pin

p = Pin(1, Pin.IN)
print("waiting for UNPLUG...")
t = time.ticks_ms()
while p.value() == 1:
    if time.ticks_diff(time.ticks_ms(), t) > 300000:
        raise Exception("timeout1")
print("DROPPED - replug!")
t = time.ticks_ms()
while p.value() == 0:
    if time.ticks_diff(time.ticks_ms(), t) > 300000:
        raise Exception("timeout2")
print("UP - listening 90s...")
u = UART(1, 115200, rx=1, tx=2)
u.init(115200, bits=8, parity=None, stop=1, rx=1, tx=2, timeout=0)
buf = bytearray()
t0 = time.ticks_ms()
while time.ticks_diff(time.ticks_ms(), t0) < 90000:
    r = u.read()
    if r:
        buf += r
    time.sleep_ms(5)
f = open("cap.txt", "wb")
f.write(bytes(buf))
f.close()
print("got", len(buf), "bytes")
