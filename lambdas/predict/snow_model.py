"""
Snow-risk predict() for the Lambda. Pure Python: no numpy, pandas or lightgbm needed.

Needs model.json (written by the training notebook) next to this file, or pass a path.

Each segment needs today's values plus the last 14 days of daily weather
(Open-Meteo: past_days=14, daily temperature_2m_mean, precipitation_sum,
surface_pressure_mean, with elevation=nan to match ERA5-Land).

    from predict import predict
    out = predict([{
        "segment_id": "S06", "elevation_m": 3900,
        "temp_c": [... 15 daily means, oldest first, today last ...],
        "precip_mm": [... 15 values ...],
        "pressure_hpa": [... 15 values ...],
        "days_since_clear_pass": 4,          # optional, picks the cutoff tier
    }])
    # -> [{"segment_id": "S06", "snow_prob": 0.71, "risk": "red", "cutoff": 0.42, "tier": "medium"}]
"""

import json
import math
import os

_MODEL = None


def load_model(path=None):
    global _MODEL
    path = path or os.path.join(os.path.dirname(os.path.abspath(__file__)), "model.json")
    with open(path) as f:
        _MODEL = json.load(f)
    return _MODEL


def make_features(temps, precips, pressures, elevation_m):
    """Same feature recipe as the training notebook. Lists are daily, oldest first, today last."""
    def last(xs, n):
        return xs[-n:] if len(xs) >= n else xs

    t, p, pr = temps[-1], precips[-1], pressures[-1]
    feats = {
        "temp_c": t,
        "precip_mm": p,
        "pressure_hpa": pr,
        "pressure_change_24h": (pr - pressures[-2]) if len(pressures) >= 2 else 0.0,
        "elevation_m": elevation_m,
        "precip_3d": sum(last(precips, 3)),
        "precip_7d": sum(last(precips, 7)),
        "temp_3d": sum(last(temps, 3)) / len(last(temps, 3)),
        "temp_7d": sum(last(temps, 7)) / len(last(temps, 7)),
        "cold_precip_14d": sum(pp for tt, pp in zip(last(temps, 14), last(precips, 14)) if tt < 1.0),
        "freezing_days_7d": sum(1 for tt in last(temps, 7) if tt < 0.0),
    }
    return feats


def _tree_value(node, x):
    while "leaf_value" not in node:
        v = x[node["split_feature"]]
        if v is None or (isinstance(v, float) and math.isnan(v)):
            go_left = node.get("default_left", True)
        else:
            go_left = v <= node["threshold"]
        node = node["left_child"] if go_left else node["right_child"]
    return node["leaf_value"]


def snow_prob(feats, model=None):
    m = model or _MODEL or load_model()
    x = [feats.get(name) for name in m["feature_names"]]
    raw = sum(_tree_value(t["tree_structure"], x) for t in m["tree_info"])
    return 1.0 / (1.0 + math.exp(-raw))


def tier_for(days_since_clear_pass):
    if days_since_clear_pass is None:
        return "stale"
    if days_since_clear_pass <= 2:
        return "fresh"
    if days_since_clear_pass <= 5:
        return "medium"
    return "stale"


def risk_for(prob, cutoff):
    if prob >= cutoff:
        return "red"
    if prob >= cutoff / 2:
        return "amber"
    return "green"


def predict(segments, model=None):
    m = model or _MODEL or load_model()
    out = []
    for s in segments:
        feats = make_features(s["temp_c"], s["precip_mm"], s["pressure_hpa"], s["elevation_m"])
        prob = snow_prob(feats, m)
        tier = tier_for(s.get("days_since_clear_pass"))
        cutoff = m["cutoffs"].get(tier, m["cutoff"]) if m.get("adaptive") else m["cutoff"]
        out.append({"segment_id": s.get("segment_id"), "snow_prob": round(prob, 3),
                    "risk": risk_for(prob, cutoff), "cutoff": round(cutoff, 3), "tier": tier})
    return out
