import time

from machine import Pin, time_pulse_us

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
print("UP - sampling pulses 7s...")
hist = {}
n = 0
t0 = time.ticks_ms()
while time.ticks_diff(time.ticks_ms(), t0) < 7000 and n < 2000:
    d = time_pulse_us(p, 0, 30000)
    if 2 < d < 500:
        hist[d] = hist.get(d, 0) + 1
        n += 1
items = sorted(hist.items())
print("total pulses:", n)
print("width_us count:")
for w, c in items:
    print(w, c)
