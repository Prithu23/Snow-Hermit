"""Email sign-up Lambda ("subscribe") for Snow Hermit.

Serves POST /subscribe via API Gateway HTTP API. Body: {"email": "you@example.com"}.
Subscribes the address to the red-segment alert SNS topic. No login: SNS sends the
address a confirmation email and only starts alerts once they click the link.
"""

from __future__ import annotations

import base64
import json
import os
import re
from typing import Any

import boto3
from botocore.exceptions import ClientError

# Pragmatic check, not full RFC 5322: one @, no spaces, a dot in the domain.
EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}$")
MAX_EMAIL_LEN = 254

_sns = None


def _get_sns():
    global _sns
    if _sns is None:
        _sns = boto3.client("sns")
    return _sns


def _cors_headers() -> dict[str, str]:
    return {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
    }


def _reply(status: int, payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "statusCode": status,
        "headers": _cors_headers(),
        "body": json.dumps(payload),
    }


def _read_body(event: dict[str, Any]) -> dict[str, Any]:
    raw = event.get("body") or "{}"
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode("utf-8")
    body = json.loads(raw)
    if not isinstance(body, dict):
        raise ValueError("Body must be a JSON object")
    return body


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    try:
        body = _read_body(event)
    except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
        return _reply(400, {"error": "Invalid JSON body"})

    email = str(body.get("email") or "").strip()
    if not email or len(email) > MAX_EMAIL_LEN or not EMAIL_RE.match(email):
        return _reply(400, {"error": "Please enter a valid email address"})

    topic_arn = os.environ.get("ALERT_TOPIC_ARN")
    if not topic_arn:
        print("ALERT_TOPIC_ARN is not configured")
        return _reply(500, {"error": "Alerts are not available right now"})

    try:
        _get_sns().subscribe(
            TopicArn=topic_arn,
            Protocol="email",
            Endpoint=email,
            ReturnSubscriptionArn=False,
        )
    except ClientError as err:
        # Log the detail, but don't leak AWS internals to the browser.
        print(f"sns.subscribe failed: {err.response.get('Error', {}).get('Code')}")
        return _reply(502, {"error": "Could not sign you up right now. Please try again later."})

    # Same answer whether the address is new or already subscribed.
    return _reply(200, {"message": "Check your inbox to confirm"})
