"""Read API Lambda ("read") for Snow Hermit.

Serves GET /segments via API Gateway HTTP API, querying DynamoDB DateIndex
for "LATEST" (or a requested ?date=YYYY-MM-DD query string).
"""

from __future__ import annotations

import json
import os
from decimal import Decimal
from typing import Any

import boto3
from boto3.dynamodb.conditions import Key

_dynamodb = None
_lambda_client = None


def _get_table():
    global _dynamodb
    if _dynamodb is None:
        _dynamodb = boto3.resource("dynamodb")
    return _dynamodb.Table(os.environ["TABLE_NAME"])


def _get_lambda():
    global _lambda_client
    if _lambda_client is None:
        _lambda_client = boto3.client("lambda")
    return _lambda_client


class DecimalEncoder(json.JSONEncoder):
    def default(self, obj: Any) -> Any:
        if isinstance(obj, Decimal):
            if obj % 1 == 0:
                return int(obj)
            return float(obj)
        return super().default(obj)


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    params = event.get("queryStringParameters") or {}
    req_date = params.get("date")
    req_hour = params.get("hour")

    if req_date and req_hour is not None:
        hour_int = max(0, min(23, int(req_hour)))
        target_key = f"{req_date}#{hour_int:02d}"
    elif req_date:
        hour_int = None
        target_key = req_date
    else:
        hour_int = None
        target_key = "LATEST"

    table = _get_table()
    response = table.query(
        IndexName="DateIndex",
        KeyConditionExpression=Key("date").eq(target_key),
    )
    items = sorted(response.get("Items", []), key=lambda x: x.get("segment_id", ""))

    # On-demand forecast scoring for custom date/hour if not yet cached in DynamoDB
    predict_fn = os.environ.get("PREDICT_FUNCTION_NAME", "")
    if not items and req_date and predict_fn:
        payload = {"date": req_date, "hour": hour_int if hour_int is not None else 6}
        _get_lambda().invoke(
            FunctionName=predict_fn,
            InvocationType="RequestResponse",
            Payload=json.dumps(payload).encode("utf-8"),
        )
        response = table.query(
            IndexName="DateIndex",
            KeyConditionExpression=Key("date").eq(target_key),
        )
        items = sorted(response.get("Items", []), key=lambda x: x.get("segment_id", ""))

    first = items[0] if items else {}
    payload = {
        "date": first.get("forecast_date", req_date or target_key),
        "hour": first.get("forecast_hour", hour_int),
        "count": len(items),
        "last_clear_pass": first.get("last_clear_pass"),
        "satellite_age_days": first.get("satellite_age_days"),
        "model_mode": first.get("model_mode"),
        "corridor_advisory": first.get("corridor_advisory"),
        "updated_at": first.get("updated_at"),
        "segments": items,
    }

    return {
        "statusCode": 200,
        "headers": {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET,OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Cache-Control": "no-cache",
        },
        "body": json.dumps(payload, cls=DecimalEncoder),
    }
