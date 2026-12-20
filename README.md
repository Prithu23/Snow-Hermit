# ❄️ Snow Hermit

**Daily snow-risk forecasts for the Manali–Keylong road, built entirely on serverless AWS.**

Every winter the Manali–Rohtang–Keylong highway in Himachal Pradesh closes and reopens with the snow, and drivers usually find out at the barrier. Snow Hermit splits the 51 km corridor into 15 segments and colours each one **green, amber or red** every morning, so you know which stretch is likely under snow before you set out. You can also ask the built-in AI assistant a question, check any other date, or get an email when a segment turns red.

- **Live map:** https://d91592s0lh281.cloudfront.net/
- **API:** https://nejc5vsbv0.execute-api.ap-south-1.amazonaws.com/segments

Built for the WeMakeDevs AWS Winter hackathon. Region: `ap-south-1` (Mumbai).

---

## Architecture

```mermaid
flowchart LR
    user([Browser])

    subgraph edge["Frontend"]
        cf[CloudFront<br/>HTTPS + caching]
        s3f[(S3<br/>frontend bucket)]
    end

    subgraph api["API"]
        apigw[API Gateway<br/>HTTP API]
    end

    subgraph compute["Lambda · Python 3.12"]
        read[read<br/>GET /segments]
        chat[chat<br/>POST /chat]
        sub[subscribe<br/>POST /subscribe]
        predict[predict<br/>score segments]
    end

    sched[EventBridge Scheduler<br/>6:00 AM IST daily]
    ddb[(DynamoDB<br/>SnowSegments)]
    s3m[(S3<br/>model bucket)]
    bedrock[Amazon Bedrock<br/>Nova Micro]
    sns[SNS topic<br/>red alerts]
    meteo[[Open-Meteo<br/>weather API]]
    inbox([Email inbox])

    user --> cf --> s3f
    user -->|fetch| apigw
    apigw --> read & chat & sub

    sched -->|cron| predict
    read -.->|date not cached yet| predict
    chat -.->|date not cached yet| predict

    predict --> meteo
    predict -->|optional model override| s3m
    predict -->|advisory text| bedrock
    predict -->|write rows| ddb
    predict -->|segment newly red| sns

    read -->|query| ddb
    chat -->|query| ddb
    chat -->|Converse| bedrock

    sub -->|Subscribe| sns
    sns -->|confirmation + alerts| inbox
```

Solid lines are the normal path. Dotted lines happen only when someone asks for a date that hasn't been scored yet.

---

## AWS services we use

| Service | What it does here | How we use it |
|---|---|---|
| **AWS Lambda** (4 functions, Python 3.12) | All the backend logic | `predict` scores the road, `read` serves the API, `chat` is the AI assistant, `subscribe` handles email sign-ups. Each has its own least-privilege role and a CloudWatch log group. |
| **Amazon EventBridge Scheduler** | The daily trigger | A schedule at `cron(0 6 * * ? *)` in the `Asia/Kolkata` time zone invokes `predict` every morning at 6:00 AM IST, with 2 retries and a 1-hour max event age. |
| **Amazon DynamoDB** | The forecast store | Table `SnowSegments` (on-demand billing), partition key `segment_id`, sort key `date`, plus a `DateIndex` GSI (`date` → `segment_id`) so one query returns all 15 segments for a day. |
| **Amazon API Gateway** (HTTP API) | The public API | `GET /segments`, `POST /chat` and `POST /subscribe`, each wired to a Lambda. CORS is open so the site can call it. Stage-wide throttling of 10 requests/second (burst 20) protects the backend and, with it, the sign-up endpoint. |
| **Amazon Bedrock** (Amazon Nova Micro) | The AI features | Writes the plain-English corridor advisory after each run, and powers the chat assistant using the Converse API with live DynamoDB data in the prompt. |
| **Amazon SNS** | Red-segment email alerts | One topic, `snow-hermit-red-alerts`. `predict` publishes when a segment turns red. `subscribe` adds email subscribers, and SNS handles the confirmation email and the unsubscribe link. |
| **Amazon S3** (2 buckets) | Model artefacts and the website | The *model bucket* holds optional overrides (`models/model.json`, `cutoffs.json`, `satellite_meta.json`). The *frontend bucket* holds the static site. Both are private, encrypted and HTTPS-only. |
| **Amazon CloudFront** | Hosting the website | Serves the frontend bucket over HTTPS using Origin Access Control, so the bucket itself is never public. |
| **Amazon CloudWatch Logs** | Observability | One log group per Lambda with 2-week retention. |
| **AWS IAM** | Security | Every function gets only the permissions it needs (listed below). |
| **AWS CDK** (TypeScript) | Infrastructure as code | The whole stack, including the website upload, deploys with one command. |

Outside AWS: **Open-Meteo** (weather forecast and history, no API key), **Leaflet** with OpenStreetMap and Esri tiles for the map, and OSRM to snap segments to the real road when you zoom in.

---

## How each feature is implemented

### 1. The daily forecast (`lambdas/predict`)
1. EventBridge Scheduler invokes `snow-hermit-predict` at 6:00 AM IST.
2. The Lambda reads the 15 corridor points from `segments.json`, then calls Open-Meteo for today's forecast and the previous 14 days of weather at each point.
3. It builds the model's features (3- and 7-day precipitation and temperature, 14-day cold precipitation, freezing days, 24-hour pressure change, elevation) and scores each segment with the LightGBM model. The model is stored as plain JSON and scored in pure Python (`snow_model.py`), so there is no LightGBM dependency, no Lambda layer and no container image.
4. Each segment becomes **red** at a snow probability of 0.343 or higher, **amber** at 0.172 or higher, otherwise **green**.
5. Satellite freshness comes from `models/satellite_meta.json` in S3 if it exists, otherwise it is estimated from cloud cover.
6. **Bedrock (Nova Micro)** writes a short corridor advisory from the scores and the weather. If Bedrock is unavailable, a rule-based advisory is used instead, so a forecast is never blocked.
7. Results are written to DynamoDB in one batch (see the data model below).

### 2. Serving the map (`lambdas/read` + `frontend/`)
- The site calls `GET /segments`. The `read` Lambda queries the `DateIndex` for the `LATEST` rows and returns the segments, the corridor advisory, the model mode and the satellite age.
- **What-if forecasts:** `GET /segments?date=YYYY-MM-DD&hour=HH` returns any date and hour. If that date and hour haven't been scored yet, `read` invokes `predict` synchronously, then reads the fresh rows. Those rows are saved under `YYYY-MM-DD#HH`, so the next request for the same date and hour is instant.

### 3. The AI assistant (`lambdas/chat`)
- The chat box on the site posts to `POST /chat`.
- The Lambda understands natural dates ("tomorrow", "next Monday", "Dec 25", "3 days ago"), loads that day's rows from DynamoDB (invoking `predict` first if needed), and puts the real numbers into the prompt.
- It then calls Bedrock's Converse API (Nova Micro, low temperature, short answers). The system prompt locks it to Snow Hermit and the Manali–Keylong corridor and tells it to answer from the live data rather than send people to a button.

### 4. Red-segment email alerts (`predict` + `lambdas/subscribe`)
- **Detecting a change:** on each *scheduled* run, `predict` compares every segment's new risk with its previous `LATEST` row. Segments that just turned red are collected into **one** SNS message (with probabilities, temperature, wind, the advisory, and which segments are still red). What-if queries never send alerts.
- **Signing up:** the "Email me red alerts" box on the site posts `{"email": "..."}` to `POST /subscribe`. The `subscribe` Lambda validates the address and calls `sns.subscribe(Protocol="email")` on the topic. SNS emails a confirmation link, and alerts start only after the person clicks it. No login or account is needed.
- **Abuse protection:** the endpoint answers the same whether an address is new or already subscribed, never exposes AWS error details, and sits behind the API's rate limit.
- **Always-on recipient:** deploy with `-c alertEmail=you@example.com` to subscribe a fixed address as well.

### 5. The website (`frontend/`)
Plain HTML, CSS and JavaScript with Leaflet, no build step. The CDK `BucketDeployment` uploads `frontend/public/` to the frontend bucket and invalidates CloudFront on every deploy, so a redeploy publishes site changes as well.

---

## DynamoDB data model

One table, three kinds of rows, all keyed by `segment_id` + `date`:

| `date` value | Meaning | Written by |
|---|---|---|
| `LATEST` | The newest scheduled forecast, also used to detect "newly red" | `predict` (scheduled run) |
| `YYYY-MM-DD` | The forecast for that day | `predict` (scheduled run) |
| `YYYY-MM-DD#HH` | An on-demand what-if forecast for a date and hour (IST) | `predict` (custom date or hour request) |

Each row holds the segment's name, position and elevation, snow probability, risk level, weather, satellite freshness, the model mode and the corridor advisory. The `DateIndex` GSI lets `read` and `chat` fetch all 15 segments for a date with a single query.

---

## Security and IAM

| Function | Permissions |
|---|---|
| `predict` | Read and write the table, read the model bucket, publish to the alert topic, `bedrock:InvokeModel` (Nova models and inference profiles) |
| `read` | Read the table, invoke `predict` |
| `chat` | Read the table, invoke `predict`, `bedrock:InvokeModel` |
| `subscribe` | `sns:Subscribe` on the alert topic only |
| Scheduler role | Invoke `predict` only, restricted to this account |

Both S3 buckets block all public access, use S3-managed encryption and require HTTPS. The website is reachable only through CloudFront. The API is public by design (it serves public forecasts), which is why it is rate limited.

---

## The model (short version)

The AWS side is serverless, and the machine-learning side is a gradient-boosted classifier trained offline.

- **Labels:** MODIS daily snow cover from Google Earth Engine (a point is snow-covered at NDSI ≥ 40; cloudy days are dropped).
- **Features:** ERA5-Land temperature, precipitation and pressure, SRTM elevation, and the look-back features above.
- **Data:** three winters, 6,810 point-days, 3,674 with a clear satellite view (1,423 snow, 2,251 no snow).
- **Training:** LightGBM, 300 trees, trained on the first two winters and tested on the third so the test is a winter the model has never seen. Cutoffs were tuned on training winters only.
- **Live inputs:** Open-Meteo, in UTC days and with `elevation=nan` so temperatures match the grid the model was trained on.

**Results on the held-out winter (2025-26):**

| Method | Precision | Recall | F2 | PR-AUC |
|---|---|---|---|---|
| Rule A: any precipitation and temp < 1 °C | 0.414 | 0.756 | 0.649 | 0.404 |
| Rule B: 7-day mean temp < −7.25 °C | 0.418 | 0.960 | 0.762 | 0.416 |
| **LightGBM, cutoff 0.34 (used live)** | **0.733** | 0.665 | 0.678 | **0.819** |

Simple rules catch most snow days but are right only about 41% of the time. The model is right 73% of the time it flags snow while still catching two thirds of snow days.

---

## Repository layout

| Path | What it is |
|---|---|
| `infra/` | AWS CDK app (TypeScript): the entire stack |
| `lambdas/predict/` | Daily scoring: `handler.py`, `predictor.py`, `snow_model.py`, bundled `model.json`, `segments.json` |
| `lambdas/read/` | `GET /segments` |
| `lambdas/chat/` | `POST /chat`, the Bedrock assistant |
| `lambdas/subscribe/` | `POST /subscribe`, email alert sign-up |
| `config/segments.json` | The 15 corridor segments (single source of truth, copied into the predict package at deploy) |
| `frontend/public/` | The static website |
| `scripts/upload_model.py` | Upload a retrained model to S3 and run the predict Lambda |

---

## Deploy

You need Node.js, the AWS CLI with a profile for the account (here `snow-hermit`), and Bedrock model access for Amazon Nova in `ap-south-1`.

```bash
cd infra
npm install
npx aws-cdk bootstrap --profile snow-hermit        # first time in an account only
npx aws-cdk deploy -c alertEmail=you@example.com --profile snow-hermit
```

`alertEmail` is optional. If you use it, keep passing it on later deploys or that subscription is removed. Click the confirmation link SNS emails you.

The deploy prints these outputs: `FrontendUrl`, `ApiUrl`, `SegmentsEndpoint`, `ChatEndpoint`, `SubscribeEndpoint`, `AlertTopicArn`, `ModelBucketName` and `TableName`.

### Try it
```bash
# Score the road right now instead of waiting for 6 AM
aws lambda invoke --function-name snow-hermit-predict \
  --profile snow-hermit --region ap-south-1 out.json && cat out.json
# expect "segments_updated": 15 and "model_mode": "lightgbm_json"

# Read the forecast
curl <SegmentsEndpoint>

# Ask the assistant
curl -X POST <ChatEndpoint> -H "Content-Type: application/json" \
  -d '{"message":"Which segments are red tomorrow?"}'

# Sign up for alerts
curl -X POST <SubscribeEndpoint> -H "Content-Type: application/json" \
  -d '{"email":"you@example.com"}'
```

### Swap in a retrained model (no redeploy)
```bash
python scripts/upload_model.py path/to/model.json
```
This uploads to `s3://snow-hermit-models-<account>-ap-south-1/models/model.json`, which the Lambda prefers over the bundled copy, and runs the Lambda once.

---

## Limitations and next steps

- MODIS can't see through cloud, so stormy days, the ones that matter most, are under-represented in the labels.
- ERA5-Land is a ~9 km grid, so temperature is a cell average rather than the height of the pass.
- Segment points follow straight lines between towns, so the zoomed-out map cuts across hairpins.
- Alerts go to every subscriber on any red segment. Per-segment or per-route preferences, SMS or WhatsApp via SNS and End User Messaging, and a scheduled Earth Engine job to publish the latest clear satellite pass are next.
- A forecast is a guide, not a road-closure notice.
