# ❄️ Snow Hermit

**Daily snow-risk forecasts for the Manali–Keylong road, built on AWS.**

Every winter, the Manali–Rohtang–Keylong highway in Himachal Pradesh closes and reopens with the snow. Drivers, truckers and tourists find out when they get to the barrier. Snow Hermit splits the 51 km corridor into 15 segments and colours each one green, amber or red every morning, so you know which stretch is likely under snow before you set out.

- **Live map:** https://preview-3ozi--snow-hermit.amplify.app
- **API:** https://nejc5vsbv0.execute-api.ap-south-1.amazonaws.com/segments

Built for the WeMakeDevs AWS Winter hackathon.

---

## How it works

```
 EventBridge Scheduler ──► Lambda: snow-hermit-predict ──► DynamoDB: SnowSegments
   (6:00 AM IST daily)       │  Open-Meteo forecast +             │
                             │  14 days of weather history        │
                             │  LightGBM model (model.json)       ▼
                             │  Bedrock (Amazon Nova)      Lambda: read ◄── API Gateway (GET /segments)
                             ▼  plain-English advisory                           ▲
                        S3: model bucket                                         │
                        (optional model / cutoff overrides)       Amplify: Leaflet map (frontend/)
```

1. **EventBridge Scheduler** runs the predict Lambda every day at 6:00 AM IST.
2. **`snow-hermit-predict`** (Python 3.12) pulls today's forecast and the past 14 days of weather for all 15 points from Open-Meteo, builds the model's features, and scores each segment.
3. Each segment gets a snow probability and a level: **red** at 0.343 or above, **amber** at 0.172 or above, otherwise **green**.
4. **Amazon Bedrock** (Amazon Nova Micro) writes a short advisory for the corridor from the scores and the weather.
5. Results go to **DynamoDB**. The **read Lambda** serves them through an **API Gateway** HTTP API.
6. The **Amplify**-hosted Leaflet map draws the corridor on satellite imagery and colours each segment.

The model is bundled with the Lambda as plain JSON and scored in pure Python (`lambdas/predict/snow_model.py`), so it needs no LightGBM, no Lambda layer and no container image. A retrained `model.json` uploaded to S3 replaces the bundled one without a redeploy.

---

## Data and model

**Corridor.** 15 points, SEG-01 (Manali, km 0) to SEG-15 (Keylong, km 51.5), spaced along the route through Rohtang. See `config/segments.json`.

**Labels: was there snow?** MODIS MOD10A1 daily snow cover from Google Earth Engine. A point counts as snow-covered when NDSI ≥ 40. Cloudy days have no label and are left out.

**Features: what did the weather do?** ERA5-Land daily temperature, precipitation and surface pressure, plus elevation from SRTM. On top of the daily values, the model uses look-back features: 3- and 7-day precipitation and temperature, cold precipitation over 14 days, freezing days in the last week, and the 24-hour pressure change.

**Dataset.** Three winters (Nov–Mar of 2023-24, 2024-25 and 2025-26): 6,810 point-days, of which 3,674 had a clear satellite view (1,423 snow, 2,251 no snow).

**Training.** LightGBM, 300 trees. Trained on the first two winters, tested on the third (2025-26) so the test is a winter the model has never seen. All cutoffs were tuned on the training winters only.

**Live forecasts** come from Open-Meteo, in UTC days and with `elevation=nan` so the temperatures match ERA5-Land's grid the way the model was trained.

### Results on the held-out winter (2025-26)

| Method | Precision | Recall | F2 | PR-AUC |
|---|---|---|---|---|
| Rule A: any precipitation and temp < 1 °C | 0.414 | 0.756 | 0.649 | 0.404 |
| Rule B: 7-day mean temp < −7.25 °C | 0.418 | 0.960 | 0.762 | 0.416 |
| **LightGBM, cutoff 0.34 (used live)** | **0.733** | 0.665 | 0.678 | **0.819** |
| LightGBM, adaptive cutoff | 0.757 | 0.539 | 0.572 | 0.819 |

Simple rules catch most snow days but are wrong more often than right: when they say "snow", it's snow only about 41% of the time. The model doubles PR-AUC (0.82 vs 0.41) and is right 73% of the time it flags snow, while still catching two thirds of snow days.

The adaptive cutoff, which changes the threshold depending on how recently the satellite had a clear view, didn't beat a single cutoff on the test winter, so the live system uses the fixed 0.343.

---

## Repository layout

| Path | What it is |
|---|---|
| `infra/` | AWS CDK app (TypeScript): S3, DynamoDB, both Lambdas, scheduler, HTTP API, Bedrock permissions |
| `lambdas/predict/` | Daily scoring Lambda: `handler.py`, `predictor.py`, `snow_model.py`, bundled `model.json`, `segments.json` |
| `lambdas/read/` | API Lambda behind `GET /segments` |
| `config/segments.json` | The 15 corridor segments |
| `frontend/` | Leaflet map hosted on Amplify |
| `scripts/upload_model.py` | Upload a retrained model to S3 and run the predict Lambda |

---

## Deploy

You need Node.js, the AWS CLI with a profile for the account (here `snow-hermit`), and Bedrock model access for Amazon Nova in `ap-south-1`.

```bash
cd infra
npm install
npx aws-cdk bootstrap --profile snow-hermit   # first time in an account only
npx aws-cdk deploy --profile snow-hermit
```

Run a forecast straight away instead of waiting for 6 AM:

```bash
aws lambda invoke --function-name snow-hermit-predict \
  --profile snow-hermit --region ap-south-1 out.json
cat out.json
```

You should see `"segments_updated": 15` and `"model_mode": "lightgbm_json"`. Then open the `/segments` endpoint or the map.

### Swap in a retrained model (no redeploy)

```bash
python scripts/upload_model.py path/to/model.json
```

This uploads to `s3://snow-hermit-models-<account>-ap-south-1/models/model.json`, which the Lambda prefers over the bundled copy, and runs the Lambda once.

---

## Limitations and next steps

- MODIS can't see through cloud, so stormy days, the ones that matter most, are under-represented in the labels.
- ERA5-Land is a ~9 km grid, so temperature is a cell average, not the exact height of the pass.
- Segment points are spaced along straight lines between towns, so map lines cut across hairpins.
- Next: a scheduled Earth Engine job to publish the latest clear satellite pass, more corridors (Manali–Leh, Srinagar–Sonamarg), and alerts by SMS or WhatsApp.
