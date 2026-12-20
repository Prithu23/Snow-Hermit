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
from datetime import date, datetime, timedelta, timezone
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


_MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
    "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}
_WEEKDAYS = {
    "monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3,
    "friday": 4, "saturday": 5, "sunday": 6,
}
_WEEKDAY_ABBR = {
    "mon": 0, "tue": 1, "tues": 1, "wed": 2, "thu": 3, "thur": 3, "thurs": 3,
    "fri": 4, "sat": 5, "sun": 6,
}
_MONTH_RE = "|".join(sorted(_MONTHS, key=len, reverse=True))
_ORD = r"(?:st|nd|rd|th)?"
_NUMBER_WORDS = {
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7,
    "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13,
    "fourteen": 14, "fifteen": 15, "sixteen": 16,
}


def _safe_date(year: int, month: int, day: int) -> date | None:
    try:
        return date(year, month, day)
    except ValueError:
        return None


def _nearest_year(month: int, day: int, today: date) -> date | None:
    """Pick the year that puts day/month closest to today (e.g. "5 jan" asked in Dec -> next year)."""
    options = [d for y in (today.year - 1, today.year, today.year + 1)
               if (d := _safe_date(y, month, day)) is not None]
    if not options:
        return None
    return min(options, key=lambda d: abs((d - today).days))


def _with_year(year_str: str | None, month: int, day: int, today: date) -> date | None:
    if year_str:
        year = int(year_str)
        if year < 100:
            year += 2000
        return _safe_date(year, month, day)
    return _nearest_year(month, day, today)


def _parse_requested_date(q: str, today: date) -> date | None:
    """Understand the date forms people type in chat. Standard library only.

    ISO (2026-12-21), "21st dec", "21 december 2026", "dec 21", "december 21st",
    "21/12", "21-12-2026" (day first, Indian style), today / tonight / tomorrow /
    yesterday / day after tomorrow / day before yesterday, "in 3 days",
    "3 days ago", weekday names ("monday", "next mon", "last friday").
    """
    m = re.search(r"\b(20\d{2})-(\d{1,2})-(\d{1,2})\b", q)
    if m:
        return _safe_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))

    # "21st dec", "21 of december 2026", "21-dec"
    m = re.search(
        rf"\b(\d{{1,2}}){_ORD}(?:\s+of)?[\s\-/]*({_MONTH_RE})\b\.?(?:,?\s*(\d{{4}}))?", q
    )
    if m:
        d = _with_year(m.group(3), _MONTHS[m.group(2)], int(m.group(1)), today)
        if d:
            return d

    # "dec 21", "december 21st, 2026" (not "dec 9am")
    m = re.search(
        rf"\b({_MONTH_RE})\b\.?[\s\-/]*(\d{{1,2}}){_ORD}(?![\d:]|\s*(?:am|pm)\b)(?:,?\s*(\d{{4}}))?", q
    )
    if m:
        d = _with_year(m.group(3), _MONTHS[m.group(1)], int(m.group(2)), today)
        if d:
            return d

    # "21/12", "21.12.2026", "21-12-26" (day first)
    # Two-part form only with "/", so decimals ("1.5") and ranges ("1-2 days") stay numbers.
    m = re.search(r"\b(\d{1,2})([/.\-])(\d{1,2})\2(\d{4}|\d{2})\b", q) or re.search(
        r"\b(\d{1,2})(/)(\d{1,2})()(?![/\d])", q
    )
    if m:
        d = _with_year(m.group(4) or None, int(m.group(3)), int(m.group(1)), today)
        if d:
            return d

    if "day after tomorrow" in q:
        return today + timedelta(days=2)
    if "day before yesterday" in q:
        return today - timedelta(days=2)
    if re.search(r"\b(tomorrow|tommorow|tmr|tmrw)\b", q):
        return today + timedelta(days=1)
    if re.search(r"\b(yesterday|yday)\b", q):
        return today - timedelta(days=1)

    num_words = "|".join(_NUMBER_WORDS)
    m = re.search(rf"\bin\s+(\d{{1,2}}|{num_words}|a)\s+(day|days|week|weeks)\b", q)
    if m:
        n = 1 if m.group(1) == "a" else int(_NUMBER_WORDS.get(m.group(1), m.group(1)))
        return today + timedelta(days=n * (7 if m.group(2).startswith("week") else 1))
    m = re.search(rf"\b(\d{{1,2}}|{num_words}|a)\s+(day|days|week|weeks)\s+ago\b", q)
    if m:
        n = 1 if m.group(1) == "a" else int(_NUMBER_WORDS.get(m.group(1), m.group(1)))
        return today - timedelta(days=n * (7 if m.group(2).startswith("week") else 1))
    if "next week" in q:
        return today + timedelta(days=7)
    if "last week" in q:
        return today - timedelta(days=7)

    # Weekday names. Abbreviations ("sun", "sat") only after on/next/this/last,
    # so "is the sun out" is not read as Sunday.
    full = "|".join(_WEEKDAYS)
    abbr = "|".join(sorted(_WEEKDAY_ABBR, key=len, reverse=True))
    m = re.search(rf"\b(?:(next|this|coming|last|on)\s+)?({full})\b", q) or re.search(
        rf"\b(next|this|coming|last|on)\s+({abbr})\b\.?", q
    )
    if m:
        modifier = m.group(1)
        wd = _WEEKDAYS.get(m.group(2), _WEEKDAY_ABBR.get(m.group(2)))
        if modifier == "last":
            back = (today.weekday() - wd) % 7 or 7
            return today - timedelta(days=back)
        ahead = (wd - today.weekday()) % 7
        if modifier == "next" and ahead == 0:
            ahead = 7
        return today + timedelta(days=ahead)

    if re.search(r"\b(today|tonight)\b", q):
        return today
    return None


def _resolve_requested_time(question: str, now_ist: datetime) -> tuple[str | None, int | None]:
    q = question.lower()
    today = now_ist.date()
    hour_match = re.search(r"\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(\d{1,2}):00\b", q)

    target_hour: int | None = None
    if "at this moment" in q or "right now" in q or "at this time" in q:
        target_hour = now_ist.hour
    elif hour_match:
        h = int(hour_match.group(1) or hour_match.group(4))
        ampm = hour_match.group(3)
        if ampm == "pm" and h < 12:
            h += 12
        elif ampm == "am" and h == 12:
            h = 0
        target_hour = max(0, min(23, h))
    elif "noon" in q or "midday" in q:
        target_hour = 12
    elif "midnight" in q:
        target_hour = 0
    elif "morning" in q:
        target_hour = 9
    elif "evening" in q or "tonight" in q:
        target_hour = 18

    req = _parse_requested_date(q, today)
    if req is None or req == today:
        # Plain "today" with no hour keeps the latest scored data.
        if target_hour is not None:
            return today.isoformat(), target_hour
        return None, None
    if target_hour is None:
        target_hour = now_ist.hour if req < today else 6
    return req.isoformat(), target_hour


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
    if req_date is None and body.get("active_date"):
        req_date = str(body["active_date"])
        req_hour = int(body["active_hour"]) if body.get("active_hour") is not None else 6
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
        "BE DIRECT AND HELPFUL: Use the CORRIDOR DATA FOR REQUESTED TIME below (which was already fetched "
        "for the user's requested date/time) to answer directly with exact counts, segment names, "
        "snow probabilities, temperatures, and wind speeds. Always state the exact forecast date and "
        "IST hour you are citing (e.g. 'For 2026-12-21 at 18:00 IST...') so there is zero ambiguity. "
        "Do NOT tell the user to click buttons or use the Date picker when the data is already provided below. "
        "Keep answers to 2-4 sentences.\n\n"
        f"CORRIDOR DATA FOR REQUESTED TIME:\n{corridor_context}"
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
