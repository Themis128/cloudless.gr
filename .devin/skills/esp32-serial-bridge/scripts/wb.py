# wmbox serial bridge module - import once, state persists in sys.modules
import _thread
import time

from machine import UART

u = UART(1, 115200, rx=1, tx=2)
u.init(115200, bits=8, parity=None, stop=1, rx=1, tx=2, timeout=0)
buf = bytearray()
lock = _thread.allocate_lock()


def _rx():
    while True:
        r = u.read()
        if r:
            with lock:
                buf.extend(r)
        else:
            time.sleep_ms(10)


_thread.start_new_thread(_rx, ())


def send(s):
    u.write(s.encode() if isinstance(s, str) else s)


def read(wait_ms=2000):
    time.sleep_ms(wait_ms)
    with lock:
        d = bytes(buf)
        buf[:] = b""
    return d.decode("utf8", "replace")


def cmd(s, wait_ms=2500):
    send(s + "\n")
    return read(wait_ms)
