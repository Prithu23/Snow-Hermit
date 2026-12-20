"""Daily prediction Lambda ("predict") for Snow Hermit.

Triggered by EventBridge Scheduler (6 AM IST daily) or manual test invocation.
Fetches Open-Meteo weather/wind/pressure data for the 15 corridor segments,
pulls 15 days of daily history for the model's look-back features, scores each
segment with the LightGBM model (model.json, pure Python), optionally
generates a one-line Amazon Bedrock driver advisory, and writes results to DynamoDB.
"""

from __future__ import annotations

import json
import os
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

import boto3
from botocore.exceptions import ClientError

from predictor import classify_risk, default_cutoffs, load_artifacts, predict_probability

IST = timezone(timedelta(hours=5, minutes=30))
SEGMENTS_PATH = Path(__file__).resolve().parent / "segments.json"

_dynamodb = None
_bedrock_runtime = None
_s3 = None
_sns = None


def _get_table():
    global _dynamodb
    if _dynamodb is None:
        _dynamodb = boto3.resource("dynamodb")
    return _dynamodb.Table(os.environ["TABLE_NAME"])


def _get_bedrock():
    global _bedrock_runtime
    if _bedrock_runtime is None:
        _bedrock_runtime = boto3.client("bedrock-runtime")
    return _bedrock_runtime


def _get_s3():
    global _s3
    if _s3 is None:
        _s3 = boto3.client("s3")
    return _s3


def _get_sns():
    global _sns
    if _sns is None:
        _sns = boto3.client("sns")
    return _sns


def _previous_risks(table, segment_ids: list[str]) -> dict[str, str]:
    """Risk level each segment had on the last scheduled run (the LATEST rows)."""
    prev: dict[str, str] = {}
    for seg_id in segment_ids:
        try:
            item = table.get_item(Key={"segment_id": seg_id, "date": "LATEST"}).get("Item")
        except ClientError as exc:
            print(f"Could not read previous risk for {seg_id}: {exc}")
            continue
        if item:
            prev[seg_id] = str(item.get("risk", ""))
    return prev


def _publish_red_alert(
    newly_red: list[dict[str, Any]],
    all_red: list[dict[str, Any]],
    target_date_str: str,
    corridor_advisory: str,
) -> bool:
    """Send one SNS message per run listing segments that just turned red."""
    topic_arn = os.environ.get("ALERT_TOPIC_ARN", "")
    if not topic_arn or not newly_red:
        return False
    lines = [
        f"{len(newly_red)} segment(s) on the Manali-Keylong road turned RED "
        f"(snow likely) for {target_date_str}:",
        "",
    ]
    for s in newly_red:
        w = s["weather"]
        lines.append(
            f"- {s['segment_name']} ({s['segment_id']}): {s['snow_prob']:.0%} snow probability, "
            f"{w.get('temperature_2m')} C, wind {w.get('wind_speed_10m')} km/h"
        )
    still_red = [s["segment_name"] for s in all_red if s not in newly_red]
    if still_red:
        lines += ["", f"Still red from before: {', '.join(still_red)}"]
    lines += ["", f"Advisory: {corridor_advisory}", "", "Check conditions before crossing high passes."]
    subject = f"Snow Hermit: {len(newly_red)} segment(s) turned red ({target_date_str})"
    try:
        _get_sns().publish(TopicArn=topic_arn, Subject=subject[:100], Message="\n".join(lines))
        return True
    except ClientError as exc:
        print(f"SNS alert failed: {exc}")
        return False


def _to_decimal(obj: Any) -> Any:
    if isinstance(obj, float):
        return Decimal(str(round(obj, 6)))
    if isinstance(obj, dict):
        return {k: _to_decimal(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_to_decimal(v) for v in obj]
    return obj


def _load_segments() -> list[dict[str, Any]]:
    return json.loads(SEGMENTS_PATH.read_text(encoding="utf-8"))


def _fetch_open_meteo(
    segments: list[dict[str, Any]],
    forecast_days: int = 1,
    past_days: int = 0,
    include_hourly: bool = False,
) -> list[dict[str, Any]]:
    lats = ",".join(str(s["lat"]) for s in segments)
    lons = ",".join(str(s["lon"]) for s in segments)
    query: dict[str, Any] = {
        "latitude": lats,
        "longitude": lons,
        "current": (
            "temperature_2m,precipitation,snowfall,snow_depth,"
            "surface_pressure,wind_speed_10m,wind_gusts_10m,cloud_cover,weather_code"
        ),
        "daily": (
            "snowfall_sum,precipitation_sum,temperature_2m_min,"
            "temperature_2m_max,wind_speed_10m_max,wind_gusts_10m_max"
        ),
        "timezone": "Asia/Kolkata",
        "forecast_days": forecast_days,
    }
    if past_days > 0:
        query["past_days"] = past_days
    if include_hourly:
        query["hourly"] = (
            "temperature_2m,precipitation,snowfall,snow_depth,"
            "surface_pressure,wind_speed_10m,wind_gusts_10m,cloud_cover"
        )
    params = urllib.parse.urlencode(query)
    url = f"https://api.open-meteo.com/v1/forecast?{params}"
    req = urllib.request.Request(url, headers={"User-Agent": "SnowHermit/1.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if isinstance(payload, dict):
        return [payload]
    return payload


HISTORY_DAYS = 14  # longest look-back window in the model (cold_precip_14d)


def _clean_series(values: list[Any], fill_zero: bool = False) -> list[float]:
    """Fill gaps: 0 for precipitation, last known value for temperature/pressure."""
    out: list[float | None] = []
    last = None
    for v in values or []:
        if v is None:
            v = 0.0 if fill_zero else last
        out.append(v)
        if v is not None:
            last = v
    first = next((v for v in out if v is not None), 0.0)
    return [float(first if v is None else v) for v in out]


def _fetch_history(
    segments: list[dict[str, Any]],
    end_date_str: str | None = None,
) -> list[dict[str, list[float]]]:
    """Daily mean temp, precip and surface pressure for the past 14 days + target day.

    Matches the training data: UTC days (timezone=GMT) and elevation=nan, which turns
    off Open-Meteo's terrain downscaling so temperatures are grid-cell averages like ERA5-Land.
    """
    query: dict[str, Any] = {
        "latitude": ",".join(str(s["lat"]) for s in segments),
        "longitude": ",".join(str(s["lon"]) for s in segments),
        "elevation": ",".join("nan" for _ in segments),
        "daily": "temperature_2m_mean,precipitation_sum,surface_pressure_mean",
        "timezone": "GMT",
    }
    if end_date_str:
        end_dt = datetime.strptime(end_date_str, "%Y-%m-%d").date()
        start_dt = end_dt - timedelta(days=HISTORY_DAYS)
        query["start_date"] = start_dt.isoformat()
        query["end_date"] = end_dt.isoformat()
    else:
        query["past_days"] = HISTORY_DAYS
        query["forecast_days"] = 1
    params = urllib.parse.urlencode(query)
    url = f"https://api.open-meteo.com/v1/forecast?{params}"
    req = urllib.request.Request(url, headers={"User-Agent": "SnowHermit/1.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if isinstance(payload, dict):
        payload = [payload]
    out = []
    for p in payload:
        d = p.get("daily") or {}
        out.append(
            {
                "temp_c": _clean_series(d.get("temperature_2m_mean")),
                "precip_mm": _clean_series(d.get("precipitation_sum"), fill_zero=True),
                "pressure_hpa": _clean_series(d.get("surface_pressure_mean")),
            }
        )
    return out


def _resolve_satellite_freshness(
    bucket: str,
    meta_key: str,
    today_ist: datetime,
    weather_list: list[dict[str, Any]],
) -> tuple[str, int]:
    """Reads latest MODIS clear-pass metadata from S3 if uploaded, else estimates from cloud cover."""
    if bucket and meta_key:
        try:
            obj = _get_s3().get_object(Bucket=bucket, Key=meta_key)
            meta = json.loads(obj["Body"].read().decode("utf-8"))
            last_pass = str(meta["last_clear_pass"])
            pass_dt = datetime.strptime(last_pass, "%Y-%m-%d").replace(tzinfo=IST)
            age = max(0, (today_ist.date() - pass_dt.date()).days)
            return last_pass, age
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            if code not in ("NoSuchKey", "404", "NotFound"):
                raise
        except Exception:
            pass

    # Fallback heuristic until GEE MODIS clear-pass job pushes satellite_meta.json to S3
    clouds = [
        float((w.get("current") or {}).get("cloud_cover", 50) or 50)
        for w in weather_list
    ]
    avg_cloud = sum(clouds) / max(1, len(clouds))
    age_days = 0 if avg_cloud < 30 else (1 if avg_cloud < 60 else 2)
    last_clear = (today_ist.date() - timedelta(days=age_days)).isoformat()
    return last_clear, age_days


def _build_rule_advisory(segment_name: str, risk: str, weather: dict[str, Any]) -> str:
    temp = weather.get("temperature_2m")
    wind = weather.get("wind_speed_10m")
    snow = weather.get("snowfall")
    if risk == "red":
        return (
            f"Snow likely at {segment_name} "
            f"({temp}°C, wind {wind} km/h, snow {snow} cm); check conditions and carry chains."
        )
    if risk == "amber":
        return (
            f"Caution on {segment_name} "
            f"({temp}°C, gusts {weather.get('wind_gusts_10m')} km/h); check road clearance before departure."
        )
    return f"Clear corridor conditions expected at {segment_name} ({temp}°C, wind {wind} km/h)."


def _generate_bedrock_corridor_advisory(
    scored_segments: list[dict[str, Any]],
    last_clear_pass: str,
    satellite_age_days: int,
) -> str | None:
    if os.environ.get("ENABLE_BEDROCK", "true").lower() != "true":
        return None
    model_id = os.environ.get("BEDROCK_MODEL_ID", "apac.amazon.nova-micro-v1:0")
    red_segs = [s["segment_name"] for s in scored_segments if s["risk"] == "red"]
    amber_segs = [s["segment_name"] for s in scored_segments if s["risk"] == "amber"]
    max_prob = max((s["snow_prob"] for s in scored_segments), default=0.0)
    min_temp = min(
        (s["weather"].get("temperature_2m", 0.0) for s in scored_segments),
        default=0.0,
    )
    max_wind = max(
        (s["weather"].get("wind_speed_10m", 0.0) for s in scored_segments),
        default=0.0,
    )

    prompt = (
        "You are a Himalayan highway winter safety dispatcher. "
        "Write ONE concise, practical driver advisory sentence (max 28 words, no markdown) "
        f"for the Manali-Keylong road (via Rohtang) today. Say 'snow likely', never that the road is closed. "
        f"Red-risk segments ({len(red_segs)}): {', '.join(red_segs[:4]) or 'none'}. "
        f"Amber-risk segments ({len(amber_segs)}): {', '.join(amber_segs[:4]) or 'none'}. "
        f"Peak snow probability: {max_prob:.0%}, lowest temp: {min_temp}°C, "
        f"peak wind: {max_wind} km/h, satellite pass age: {satellite_age_days} days ({last_clear_pass})."
    )

    try:
        resp = _get_bedrock().converse(
            modelId=model_id,
            messages=[{"role": "user", "content": [{"text": prompt}]}],
            inferenceConfig={"maxTokens": 80, "temperature": 0.3},
        )
        content = resp["output"]["message"]["content"]
        text = " ".join(part.get("text", "") for part in content).strip()
        return text or None
    except Exception as exc:
        print(f"Bedrock advisory fallback triggered: {exc}")
        return None


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    now_ist = datetime.now(IST)
    custom_date = (event or {}).get("date")
    custom_hour = (event or {}).get("hour")
    is_custom = bool(custom_date)

    target_date_str = str(custom_date) if custom_date else now_ist.date().isoformat()
    target_hour = int(custom_hour) if custom_hour is not None else now_ist.hour
    target_hour = max(0, min(23, target_hour))
    target_ref_dt = (
        datetime.strptime(target_date_str, "%Y-%m-%d").replace(hour=target_hour, tzinfo=IST)
        if is_custom
        else now_ist
    )
    updated_at = now_ist.isoformat()

    bucket = os.environ.get("MODEL_BUCKET", "")
    model_key = os.environ.get("MODEL_KEY", "models/model.pkl")
    cutoffs_key = os.environ.get("CUTOFFS_KEY", "models/cutoffs.json")
    sat_meta_key = os.environ.get("SAT_META_KEY", "models/satellite_meta.json")
    model_json_key = os.environ.get("MODEL_JSON_KEY", "models/model.json")

    segments = _load_segments()
    weather_list = _fetch_open_meteo(
        segments,
        forecast_days=14 if is_custom else 1,
        past_days=14 if is_custom else 0,
        include_hourly=is_custom,
    )
    model, cutoffs = load_artifacts(bucket, model_key, cutoffs_key, model_json_key)
    cutoffs = cutoffs or default_cutoffs(model)
    history_list = _fetch_history(segments, target_date_str if is_custom else None)
    last_clear_pass, satellite_age_days = _resolve_satellite_freshness(
        bucket, sat_meta_key, target_ref_dt, weather_list
    )

    scored: list[dict[str, Any]] = []
    model_mode = "dummy"

    for seg, wx, hist in zip(segments, weather_list, history_list):
        current = wx.get("current") or {}
        daily = wx.get("daily") or {}
        hourly = wx.get("hourly") or {}

        hour_idx = None
        if is_custom and isinstance(hourly.get("time"), list):
            target_ts = f"{target_date_str}T{target_hour:02d}:00"
            if target_ts in hourly["time"]:
                hour_idx = hourly["time"].index(target_ts)

        day_idx = 0
        if is_custom and isinstance(daily.get("time"), list) and target_date_str in daily["time"]:
            day_idx = daily["time"].index(target_date_str)

        def _val(key: str, default: float = 0.0) -> float:
            if hour_idx is not None and isinstance(hourly.get(key), list):
                v = hourly[key][hour_idx]
                return float(v or 0.0)
            return float(current.get(key, default) or default)

        def _daily_val(key: str, default: float = 0.0) -> float:
            vals = daily.get(key)
            if isinstance(vals, list) and len(vals) > day_idx:
                return float(vals[day_idx] or 0.0)
            return default

        weather_snapshot = {
            "temperature_2m": _val("temperature_2m"),
            "precipitation": _val("precipitation"),
            "snowfall": _val("snowfall"),
            "snow_depth": _val("snow_depth"),
            "surface_pressure": _val("surface_pressure"),
            "wind_speed_10m": _val("wind_speed_10m"),
            "wind_gusts_10m": _val("wind_gusts_10m"),
            "cloud_cover": _val("cloud_cover"),
            "snowfall_sum_24h": _daily_val("snowfall_sum"),
            "temp_min_24h": _daily_val("temperature_2m_min"),
            "temp_max_24h": _daily_val("temperature_2m_max"),
        }

        features = {
            "segment_id": seg["segment_id"],
            "elevation_m": seg["elevation_m"],
            "satellite_age_days": satellite_age_days,
            "history": hist,
            **weather_snapshot,
        }
        snow_prob, model_mode = predict_probability(model, features)
        risk, amber_cutoff, red_cutoff = classify_risk(
            snow_prob, satellite_age_days, cutoffs
        )
        advisory = _build_rule_advisory(seg["name"], risk, weather_snapshot)

        scored.append(
            {
                "segment_id": seg["segment_id"],
                "segment_name": seg["name"],
                "lat": seg["lat"],
                "lon": seg["lon"],
                "elevation_m": seg["elevation_m"],
                "path": seg["path"],
                "snow_prob": round(snow_prob, 4),
                "risk": risk,
                "amber_cutoff": amber_cutoff,
                "red_cutoff": red_cutoff,
                "last_clear_pass": last_clear_pass,
                "satellite_age_days": satellite_age_days,
                "advisory": advisory,
                "model_mode": model_mode,
                "model_features": features.get("model_features", {}),
                "weather": weather_snapshot,
                "updated_at": updated_at,
                "forecast_date": target_date_str,
                "forecast_hour": target_hour,
            }
        )

    corridor_advisory = _generate_bedrock_corridor_advisory(
        scored, last_clear_pass, satellite_age_days
    )
    if not corridor_advisory:
        red_count = sum(1 for s in scored if s["risk"] == "red")
        amber_count = sum(1 for s in scored if s["risk"] == "amber")
        corridor_advisory = (
            f"Corridor status for {target_date_str} {target_hour:02d}:00 IST: "
            f"{red_count} high-risk and {amber_count} caution segments; "
            "verify conditions before crossing high passes."
        )

    table = _get_table()

    # Alerts only for the scheduled/live run, not for what-if (custom date) queries.
    alert_sent = False
    newly_red_ids: list[str] = []
    if not is_custom:
        prev = _previous_risks(table, [s["segment_id"] for s in scored])
        all_red = [s for s in scored if s["risk"] == "red"]
        newly_red = [s for s in all_red if prev.get(s["segment_id"]) != "red"]
        newly_red_ids = [s["segment_id"] for s in newly_red]
        alert_sent = _publish_red_alert(newly_red, all_red, target_date_str, corridor_advisory)

    with table.batch_writer() as batch:
        for item in scored:
            base = {**item, "corridor_advisory": corridor_advisory}
            if is_custom:
                batch.put_item(
                    Item=_to_decimal({**base, "date": f"{target_date_str}#{target_hour:02d}"})
                )
            else:
                batch.put_item(Item=_to_decimal({**base, "date": target_date_str}))
                batch.put_item(Item=_to_decimal({**base, "date": "LATEST"}))

    return {
        "status": "ok",
        "date": target_date_str,
        "hour": target_hour,
        "segments_updated": len(scored),
        "model_mode": model_mode,
        "last_clear_pass": last_clear_pass,
        "satellite_age_days": satellite_age_days,
        "corridor_advisory": corridor_advisory,
        "newly_red": newly_red_ids,
        "alert_sent": alert_sent,
    }
