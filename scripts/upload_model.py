"""Helper script for Saturday afternoon model swap.

Uploads a trained model (model.json or model.pkl, plus optional cutoffs.json /
satellite_meta.json) to the Snow Hermit S3 model bucket and triggers snow-hermit-predict.

The Manali-Keylong model.json is already bundled in lambdas/predict/, so this is only
needed to swap in a retrained model without redeploying:
    python scripts/upload_model.py path/to/model.json
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import boto3


def main() -> int:
    parser = argparse.ArgumentParser(description="Upload model.pkl to S3 and trigger predict Lambda.")
    parser.add_argument("model_path", help="Local path to model.json (preferred) or model.pkl")
    parser.add_argument("--cutoffs", help="Optional local path to cutoffs.json")
    parser.add_argument("--sat-meta", help="Optional local path to satellite_meta.json")
    parser.add_argument("--profile", default="snow-hermit", help="AWS CLI profile (default: snow-hermit)")
    parser.add_argument("--region", default="ap-south-1", help="AWS region (default: ap-south-1)")
    args = parser.parse_args()

    model_file = Path(args.model_path)
    if not model_file.exists():
        print(f"Error: {model_file} not found.", file=sys.stderr)
        return 1

    session = boto3.Session(profile_name=args.profile, region_name=args.region)
    sts = session.client("sts")
    account_id = sts.get_caller_identity()["Account"]
    bucket = f"snow-hermit-models-{account_id}-{args.region}"

    s3 = session.client("s3")
    key = "models/model.json" if model_file.suffix == ".json" else "models/model.pkl"
    print(f"Uploading {model_file} -> s3://{bucket}/{key} ...")
    s3.upload_file(str(model_file), bucket, key)

    if args.cutoffs:
        print(f"Uploading {args.cutoffs} -> s3://{bucket}/models/cutoffs.json ...")
        s3.upload_file(args.cutoffs, bucket, "models/cutoffs.json")

    if args.sat_meta:
        print(f"Uploading {args.sat_meta} -> s3://{bucket}/models/satellite_meta.json ...")
        s3.upload_file(args.sat_meta, bucket, "models/satellite_meta.json")

    lam = session.client("lambda")
    print("Invoking snow-hermit-predict ...")
    resp = lam.invoke(FunctionName="snow-hermit-predict", InvocationType="RequestResponse")
    payload = json.loads(resp["Payload"].read().decode("utf-8"))
    print(json.dumps(payload, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
