"""Model loader and inference adapter for Snow Hermit.

Supports two modes automatically:
1. Dummy mode (default before Saturday 1 PM handoff): generates a random
   snow-blockage probability when no model.pkl is present in S3.
2. Real model mode: downloads model.pkl (and optional cutoffs.json) from S3
   into /tmp and calls predict_proba / predict(features) -> float in [0, 1].
"""

from __future__ import annotations

import json
import os
import pickle
import random
from pathlib import Path
from typing import Any

import boto3
from botocore.exceptions import ClientError

TMP_MODEL_PATH = Path("/tmp/model.pkl")
TMP_CUTOFFS_PATH = Path("/tmp/cutoffs.json")
TMP_ETAG_PATH = Path("/tmp/model.etag")

_s3_client = None
_cached_model: Any = None
_cached_cutoffs: dict[str, Any] | None = None


def _get_s3():
    global _s3_client
    if _s3_client is None:
        _s3_client = boto3.client("s3")
    return _s3_client


def _download_if_exists(bucket: str, key: str, dest: Path) -> bool:
    if not bucket or not key:
        return False
    s3 = _get_s3()
    try:
        head = s3.head_object(Bucket=bucket, Key=key)
        etag = head.get("ETag", "")
        if dest == TMP_MODEL_PATH and TMP_ETAG_PATH.exists() and dest.exists():
            if TMP_ETAG_PATH.read_text().strip() == etag:
                return True
        s3.download_file(bucket, key, str(dest))
        if dest == TMP_MODEL_PATH:
            TMP_ETAG_PATH.write_text(etag)
        return True
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "")
        if code in ("404", "NoSuchKey", "NotFound"):
            return False
        raise


def load_artifacts(bucket: str, model_key: str, cutoffs_key: str) -> tuple[Any | None, dict[str, Any]]:
    """Loads model.pkl and cutoffs.json from S3 if available."""
    global _cached_model, _cached_cutoffs

    if _download_if_exists(bucket, model_key, TMP_MODEL_PATH):
        with TMP_MODEL_PATH.open("rb") as fh:
            _cached_model = pickle.load(fh)
    else:
        _cached_model = None

    if _download_if_exists(bucket, cutoffs_key, TMP_CUTOFFS_PATH):
        _cached_cutoffs = json.loads(TMP_CUTOFFS_PATH.read_text(encoding="utf-8"))
    else:
        _cached_cutoffs = {}

    return _cached_model, _cached_cutoffs or {}


def predict_probability(model: Any | None, features: dict[str, Any]) -> tuple[float, str]:
    """Returns (snow_probability, model_mode).

    When the teammate hands off model.pkl (scikit-learn / LightGBM / custom
    callable), this handles:
      - callable(features) -> float
      - estimator.predict_proba([feature_vector])[:, 1]
      - estimator.predict([feature_vector])
    """
    if model is not None:
        if callable(model):
            prob = float(model(features))
            return max(0.0, min(1.0, prob)), "model_pkl_callable"

        ordered_cols = [
            "elevation_m",
            "temperature_2m",
            "precipitation",
            "snowfall",
            "snow_depth",
            "surface_pressure",
            "wind_speed_10m",
            "wind_gusts_10m",
            "cloud_cover",
            "satellite_age_days",
        ]
        row = [[float(features.get(col, 0.0) or 0.0) for col in ordered_cols]]
        if hasattr(model, "predict_proba"):
            prob = float(model.predict_proba(row)[0][1])
            return max(0.0, min(1.0, prob)), "model_pkl"
        if hasattr(model, "predict"):
            prob = float(model.predict(row)[0])
            return max(0.0, min(1.0, prob)), "model_pkl"

    # Dummy baseline until Saturday 1 PM ML handoff:
    # Random probability per segment (with a gentle elevation nudge so demo map shows green/amber/red).
    rng = random.Random()
    elev = float(features.get("elevation_m", 3000) or 3000)
    base = rng.uniform(0.05, 0.92)
    if elev >= 4200:
        base = min(0.98, base + 0.12)
    return round(base, 4), "dummy"


def classify_risk(
    snow_prob: float,
    satellite_age_days: int,
    cutoffs: dict[str, Any] | None = None,
) -> tuple[str, float, float]:
    """Applies adaptive cutoffs based on satellite freshness.

    When satellite imagery is stale (higher N days since last clear MODIS pass),
    thresholds tighten downward to reduce dangerous 'missed snow' errors.
    """
    cutoffs = cutoffs or {}
    base_red = float(cutoffs.get("red", 0.65))
    base_amber = float(cutoffs.get("amber", 0.35))

    # Stale satellite penalty: tighten cutoffs by 0.03 per day beyond 1 day (capped at 0.12)
    staleness_penalty = min(0.12, max(0, satellite_age_days - 1) * 0.03)
    red_cutoff = round(max(0.40, base_red - staleness_penalty), 3)
    amber_cutoff = round(max(0.20, base_amber - staleness_penalty), 3)

    if snow_prob >= red_cutoff:
        return "red", amber_cutoff, red_cutoff
    if snow_prob >= amber_cutoff:
        return "amber", amber_cutoff, red_cutoff
    return "green", amber_cutoff, red_cutoff
