"""단일 가상 관로에서 압력파 도달 시간차로 발생 위치를 추정합니다."""
from dataclasses import dataclass
from math import exp, sin, tau

PIPE_LENGTH_M = 1200
WAVE_SPEED_MPS = 900
SAMPLE_RATE_HZ = 1000
THRESHOLD = 0.15


@dataclass(frozen=True)
class SurgeResult:
    time_ms: list[int]
    pressure_a: list[float]
    pressure_b: list[float]
    arrival_a_ms: int
    arrival_b_ms: int
    estimated_m: float


def locate_surge(source_m: int) -> SurgeResult:
    if not 0 <= source_m <= PIPE_LENGTH_M:
        raise ValueError("발생 위치는 가상 관로 안에 있어야 합니다.")
    time_ms = list(range(1601))

    def waveform(distance_m):
        arrival_s = 0.08 + distance_m / WAVE_SPEED_MPS
        values = []
        for sample in time_ms:
            elapsed = sample / SAMPLE_RATE_HZ - arrival_s
            pulse = exp(-elapsed * 12) * sin(tau * 18 * elapsed) if elapsed >= 0 else 0
            values.append(4 + 1.2 * pulse)
        return values

    pressure_a = waveform(source_m)
    pressure_b = waveform(PIPE_LENGTH_M - source_m)
    arrival_a = next(t for t, y in zip(time_ms, pressure_a) if y >= 4 + THRESHOLD)
    arrival_b = next(t for t, y in zip(time_ms, pressure_b) if y >= 4 + THRESHOLD)
    estimated = (PIPE_LENGTH_M + WAVE_SPEED_MPS * (arrival_a - arrival_b) / 1000) / 2
    return SurgeResult(time_ms, pressure_a, pressure_b, arrival_a, arrival_b,
                       min(PIPE_LENGTH_M, max(0, estimated)))
