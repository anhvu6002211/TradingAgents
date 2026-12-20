"""Bounded evidence for delaying analysis only. Never set or replace the system clock."""
from __future__ import annotations

import math
import socket
import struct
import threading
import time
from dataclasses import dataclass

_HOSTS = ('time.windows.com', 'time.cloudflare.com', 'time.google.com')
_EPOCH = 2208988800
_MAX_RTT = .150
_MAX_DRIFT = .015
_REFRESH = 60.0
_TTL = 75.0
MAX_LEAD = 2.0


@dataclass(frozen=True)
class Sample:
    offset: float
    delay: float
    address: str


def _sample(host: str) -> Sample | None:
    # Connected UDP restricts the reply to this peer. No business data in the packet.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(.5)
        sock.connect((host, 123))
        address = sock.getpeername()[0]
        start = time.monotonic()
        sent = time.time()
        stamp = struct.pack('!Q', int((sent + _EPOCH) * 2**32) % 2**64)
        sock.send(b'\x23' + bytes(39) + stamp)
        data = sock.recv(512)
        received = time.time()
        elapsed = time.monotonic() - start
    if (len(data) < 48 or data[0] >> 6 == 3 or (data[0] >> 3) & 7 not in (3, 4)
            or data[0] & 7 != 4 or not 1 <= data[1] <= 15 or data[24:32] != stamp
            or not 0 < elapsed <= _MAX_RTT or abs(received - sent - elapsed) > _MAX_DRIFT):
        return None
    # Unfold NTP seconds in the local era (including the 2036 wrap).
    def delta(index: int, local: float) -> float:
        raw = struct.unpack_from('!Q', data, index)[0] / 2**32 - _EPOCH - local
        return raw - round(raw / 2**32) * 2**32

    inbound = delta(32, sent)
    outbound = delta(40, received)
    delay = inbound - outbound
    if not 0 <= delay <= min(_MAX_RTT, received - sent + .001):
        return None
    return Sample((inbound + outbound) / 2, delay, address)


@dataclass(frozen=True)
class Evidence:
    wall: float
    mono: float
    supported_lead: float

    def covers(self, lead: float, now: float, monotonic: float) -> bool:
        elapsed = monotonic - self.mono
        drift = now - self.wall - elapsed
        return (0 <= elapsed <= _TTL and abs(drift) <= _MAX_DRIFT
                and 0 < lead <= MAX_LEAD and lead <= self.supported_lead - drift)


def _measure() -> Evidence | None:
    mono, wall = time.monotonic(), time.time()
    readings: dict[str, Sample] = {}
    for host in _HOSTS:
        try:
            sample = _sample(host)
        except OSError:
            continue
        if sample is not None:
            readings[sample.address] = sample
    elapsed = time.monotonic() - mono
    if len(readings) < 2 or not 0 <= elapsed <= 3 or abs(time.time() - wall - elapsed) > _MAX_DRIFT:
        return None
    offsets = [s.offset for s in readings.values()]
    if not 0 < min(offsets) <= max(offsets) <= MAX_LEAD or max(offsets) - min(offsets) > .050:
        return None
    # Use the least favorable delay bound, not an average or broker-derived correction.
    bound = min(s.offset - s.delay / 2 for s in readings.values())
    return Evidence(wall, mono, bound) if bound > 0 else None


class AnalysisClock:
    """One lazy, rate-limited probe per bridge; DNS/network never block the caller."""
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._next = -math.inf
        self._running = False
        self._evidence: Evidence | None = None

    def _refresh(self) -> None:
        evidence = None
        try:
            evidence = _measure()
        finally:
            with self._lock:
                self._evidence = evidence
                self._running = False

    def supports(self, lead: float, now: float) -> bool:
        with self._lock:
            mono = time.monotonic()
            if not self._running and mono >= self._next:
                self._next = mono + _REFRESH
                self._running = True
                try:
                    threading.Thread(target=self._refresh, daemon=True).start()
                except RuntimeError:
                    self._running = False
                    self._evidence = None
            return self._evidence is not None and self._evidence.covers(lead, now, mono)
