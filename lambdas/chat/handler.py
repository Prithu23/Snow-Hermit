"""Bedrock chat assistant Lambda ("chat") for Snow Hermit.

Serves POST /chat via API Gateway HTTP API.
Locked strictly to Snow Hermit and the Manali-Keylong mountain corridor.
Automatically fetches live, forecast, or historical corridor data from
DynamoDB (and triggers snow-hermit-predict on-demand if not cached yet)
so it answers with real numbers instead of telling the user to look it up.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

import boto3
from boto3.dynamodb.conditions import Key

IST = timezone(timedelta(hours=5, minutes=30))

_dynamodb = None
_bedrock_runtime = None
_lambda_client = None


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


def _get_lambda():
    global _lambda_client
    if _lambda_client is None:
        _lambda_client = boto3.client("lambda")
    return _lambda_client


def _cors_headers() -> dict[str, str]:
    return {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
    }


def _to_float(val: Any) -> float:
    if isinstance(val, Decimal):
        return float(val)
    return float(val or 0.0)


def _resolve_requested_time(question: str, now_ist: datetime) -> tuple[str | None, int | None]:
    q = question.lower()
    explicit = re.search(r"\b(20\d{2}-\d{2}-\d{2})\b", q)
    hour_match = re.search(r"\b(\d{1,2})\s*(?:am|pm|:00)\b", q)

    target_hour: int | None = None
    if "at this moment" in q or "right now" in q or "at this time" in q:
        target_hour = now_ist.hour
    elif hour_match:
        h = int(hour_match.group(1))
        if "pm" in hour_match.group(0) and h < 12:
            h += 12
        elif "am" in hour_match.group(0) and h == 12:
            h = 0
        target_hour = max(0, min(23, h))

    if explicit:
        return explicit.group(1), target_hour if target_hour is not None else 6
    if "yesterday" in q:
        return (now_ist.date() - timedelta(days=1)).isoformat(), (
            target_hour if target_hour is not None else now_ist.hour
        )
    if "tomorrow" in q:
        return (now_ist.date() + timedelta(days=1)).isoformat(), (
            target_hour if target_hour is not None else 6
        )
    if target_hour is not None:
        return now_ist.date().isoformat(), target_hour
    return None, None


def _load_corridor_context(req_date: str | None, req_hour: int | None) -> str:
    table = _get_table()
    if req_date and req_hour is not None:
        target_key = f"{req_date}#{req_hour:02d}"
    elif req_date:
        target_key = req_date
    else:
        target_key = "LATEST"

    resp = table.query(
        IndexName="DateIndex",
        KeyConditionExpression=Key("date").eq(target_key),
    )
    items = sorted(resp.get("Items", []), key=lambda x: x.get("segment_id", ""))

    predict_fn = os.environ.get("PREDICT_FUNCTION_NAME", "")
    if not items and req_date and predict_fn:
        _get_lambda().invoke(
            FunctionName=predict_fn,
            InvocationType="RequestResponse",
            Payload=json.dumps(
                {"date": req_date, "hour": req_hour if req_hour is not None else 6}
            ).encode("utf-8"),
        )
        resp = table.query(
            IndexName="DateIndex",
            KeyConditionExpression=Key("date").eq(target_key),
        )
        items = sorted(resp.get("Items", []), key=lambda x: x.get("segment_id", ""))

    if not items:
        return f"No corridor data available for {target_key}."

    first = items[0]
    red_count = sum(1 for s in items if s.get("risk") == "red")
    amber_count = sum(1 for s in items if s.get("risk") == "amber")
    green_count = sum(1 for s in items if s.get("risk") == "green")
    hr_str = f" {req_hour:02d}:00 IST" if req_hour is not None else ""

    lines = [
        f"Forecast date: {first.get('forecast_date', req_date or 'LATEST')}{hr_str}, "
        f"Summary counts: {red_count} red, {amber_count} amber, {green_count} green (out of {len(items)} segments). "
        f"Last clear satellite pass: {first.get('last_clear_pass', 'unknown')} "
        f"({first.get('satellite_age_days', '?')} days ago), "
        f"Model: {first.get('model_mode', 'unknown')}.",
        f"Corridor advisory: {first.get('corridor_advisory', '')}",
        "Segments:",
    ]
    for seg in items:
        wx = seg.get("weather") or {}
        prob_pct = round(_to_float(seg.get("snow_prob")) * 100)
        lines.append(
            f"- {seg.get('segment_id')} {seg.get('segment_name')}: "
            f"risk={seg.get('risk')}, snow_prob={prob_pct}%, "
            f"temp={_to_float(wx.get('temperature_2m'))}C, "
            f"wind={_to_float(wx.get('wind_speed_10m'))}km/h, "
            f"pressure={_to_float(wx.get('surface_pressure'))}hPa"
        )
    return "\n".join(lines)


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    try:
        body = json.loads(event.get("body") or "{}")
    except json.JSONDecodeError:
        return {
            "statusCode": 400,
            "headers": _cors_headers(),
            "body": json.dumps({"error": "Invalid JSON body"}),
        }

    question = str(body.get("message") or "").strip()
    if not question:
        return {
            "statusCode": 400,
            "headers": _cors_headers(),
            "body": json.dumps({"error": "Message is required"}),
        }

    now_ist = datetime.now(IST)
    req_date, req_hour = _resolve_requested_time(question, now_ist)
    corridor_context = _load_corridor_context(req_date, req_hour)
    model_id = os.environ.get("BEDROCK_MODEL_ID", "apac.amazon.nova-micro-v1:0")

    system_prompt = (
        "You are the Snow Hermit Assistant for the Manali-Keylong mountain corridor "
        "(Solang, Palchan, Gulaba, Marhi, Rohtang, Gramphu, Khoksar, Sissu, Tandi, Keylong). "
        "STRICT SCOPE: Answer ONLY questions about Snow Hermit, road snow-blockage risk, "
        "weather/wind/pressure/satellite freshness on this Manali-Keylong corridor, "
        "or how to use this app. Assume all questions about weather, snow, segments, "
        "red/amber/green counts, or dates refer to the Manali-Keylong corridor unless "
        "they explicitly name another region. Politely refuse off-topic questions in one sentence. "
        "BE DIRECT AND HELPFUL: Use the LIVE CORRIDOR DATA below (which was already fetched "
        "for the user's requested date/time) to answer directly with exact counts, segment names, "
        "snow probabilities, temperatures, and wind speeds. Do NOT tell the user to click buttons "
        "or use the Date picker when the data is already provided below. Keep answers to 2-4 sentences.\n\n"
        f"LIVE CORRIDOR DATA:\n{corridor_context}"
    )

    try:
        resp = _get_bedrock().converse(
            modelId=model_id,
            system=[{"text": system_prompt}],
            messages=[{"role": "user", "content": [{"text": question}]}],
            inferenceConfig={"maxTokens": 250, "temperature": 0.2},
        )
        content = resp["output"]["message"]["content"]
        reply = " ".join(part.get("text", "") for part in content).strip()
    except Exception as exc:
        print(f"Bedrock chat error: {exc}")
        reply = (
            "I couldn't reach the Snow Hermit AI assistant right now. "
            "You can still inspect each segment on the map."
        )

    return {
        "statusCode": 200,
        "headers": _cors_headers(),
        "body": json.dumps({"reply": reply}),
    }
