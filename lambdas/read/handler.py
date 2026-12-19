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


def _get_table():
    global _dynamodb
    if _dynamodb is None:
        _dynamodb = boto3.resource("dynamodb")
    return _dynamodb.Table(os.environ["TABLE_NAME"])


class DecimalEncoder(json.JSONEncoder):
    def default(self, obj: Any) -> Any:
        if isinstance(obj, Decimal):
            if obj % 1 == 0:
                return int(obj)
            return float(obj)
        return super().default(obj)


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    params = event.get("queryStringParameters") or {}
    target_date = params.get("date") or "LATEST"

    table = _get_table()
    response = table.query(
        IndexName="DateIndex",
        KeyConditionExpression=Key("date").eq(target_date),
    )
    items = sorted(response.get("Items", []), key=lambda x: x.get("segment_id", ""))

    first = items[0] if items else {}
    payload = {
        "date": first.get("forecast_date", target_date),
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
