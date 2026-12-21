def clamp(value: int, lower: int = 0, upper: int = 100) -> int:
    return max(lower, min(value, upper))
