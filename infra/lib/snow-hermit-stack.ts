import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as cdk from "aws-cdk-lib";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import { Construct } from "constructs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class SnowHermitStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const repoRoot = path.resolve(__dirname, "../..");
    const segmentsSrc = path.join(repoRoot, "config", "segments.json");
    const predictDir = path.join(repoRoot, "lambdas", "predict");
    const readDir = path.join(repoRoot, "lambdas", "read");
    const chatDir = path.join(repoRoot, "lambdas", "chat");
    const subscribeDir = path.join(repoRoot, "lambdas", "subscribe");
    const frontendPublicDir = path.join(repoRoot, "frontend", "public");

    // Keep config/segments.json as single source of truth for Lambda packaging
    fs.copyFileSync(segmentsSrc, path.join(predictDir, "segments.json"));

    // 1. S3 Bucket for ML artifacts (model.pkl, cutoffs.json, satellite_meta.json)
    const modelBucket = new s3.Bucket(this, "ModelBucket", {
      bucketName: `snow-hermit-models-${this.account}-${this.region}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // 2. DynamoDB Table for corridor segment predictions
    const segmentsTable = new dynamodb.Table(this, "SnowSegmentsTable", {
      tableName: "SnowSegments",
      partitionKey: { name: "segment_id", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "date", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    segmentsTable.addGlobalSecondaryIndex({
      indexName: "DateIndex",
      partitionKey: { name: "date", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "segment_id", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // 2b. SNS topic for "segment turned red" alerts.
    // Email comes from CDK context: cdk deploy -c alertEmail=you@example.com
    const alertTopic = new sns.Topic(this, "RedAlertTopic", {
      topicName: "snow-hermit-red-alerts",
      displayName: "Snow Hermit alerts",
    });
    const alertEmail = this.node.tryGetContext("alertEmail");
    if (alertEmail) {
      alertTopic.addSubscription(new subs.EmailSubscription(String(alertEmail)));
    }

    // 3. Lambda "predict" (Event Function - On-Demand)
    const predictLogGroup = new logs.LogGroup(this, "PredictLogGroup", {
      logGroupName: "/aws/lambda/snow-hermit-predict",
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const predictFn = new lambda.Function(this, "PredictFunction", {
      functionName: "snow-hermit-predict",
      description: "Fetches Open-Meteo weather, scores road segments, writes to DynamoDB",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "handler.lambda_handler",
      code: lambda.Code.fromAsset(predictDir),
      memorySize: 256,
      timeout: cdk.Duration.seconds(60),
      logGroup: predictLogGroup,
      environment: {
        TABLE_NAME: segmentsTable.tableName,
        MODEL_BUCKET: modelBucket.bucketName,
        MODEL_KEY: "models/model.pkl",
        CUTOFFS_KEY: "models/cutoffs.json",
        SAT_META_KEY: "models/satellite_meta.json",
        BEDROCK_MODEL_ID: "apac.amazon.nova-micro-v1:0",
        ENABLE_BEDROCK: "true",
        ALERT_TOPIC_ARN: alertTopic.topicArn,
      },
    });

    // Read is needed to compare against the previous LATEST risk (newly-red detection)
    segmentsTable.grantReadWriteData(predictFn);
    alertTopic.grantPublish(predictFn);
    modelBucket.grantRead(predictFn);

    predictFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "InvokeBedrockAdvisory",
        effect: iam.Effect.ALLOW,
        actions: ["bedrock:InvokeModel"],
        resources: [
          "arn:aws:bedrock:*::foundation-model/amazon.nova-micro-v1:0",
          "arn:aws:bedrock:*::foundation-model/amazon.nova-lite-v1:0",
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/*`,
        ],
      })
    );

    // 4. EventBridge Scheduler - daily at 6:00 AM IST
    const schedulerRole = new iam.Role(this, "SchedulerInvokeRole", {
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
        conditions: {
          StringEquals: {
            "aws:SourceAccount": this.account,
          },
        },
      }),
    });
    predictFn.grantInvoke(schedulerRole);

    new scheduler.CfnSchedule(this, "DailyPredictSchedule", {
      name: "snow-hermit-daily-predict",
      description: "Runs Snow Hermit predict Lambda daily at 6 AM IST",
      scheduleExpression: "cron(0 6 * * ? *)",
      scheduleExpressionTimezone: "Asia/Kolkata",
      flexibleTimeWindow: { mode: "OFF" },
      state: "ENABLED",
      target: {
        arn: predictFn.functionArn,
        roleArn: schedulerRole.roleArn,
        retryPolicy: {
          maximumEventAgeInSeconds: 3600,
          maximumRetryAttempts: 2,
        },
      },
    });

    // 5. Lambda "read" (Event Function - On-Demand)
    const readLogGroup = new logs.LogGroup(this, "ReadLogGroup", {
      logGroupName: "/aws/lambda/snow-hermit-read",
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const readFn = new lambda.Function(this, "ReadFunction", {
      functionName: "snow-hermit-read",
      description: "Reads latest Snow Hermit corridor segment risks from DynamoDB",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "handler.lambda_handler",
      code: lambda.Code.fromAsset(readDir),
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      logGroup: readLogGroup,
      environment: {
        TABLE_NAME: segmentsTable.tableName,
        PREDICT_FUNCTION_NAME: predictFn.functionName,
      },
    });

    segmentsTable.grantReadData(readFn);
    predictFn.grantInvoke(readFn);

    // 6. Lambda "chat" (Bedrock Nova assistant)
    const chatLogGroup = new logs.LogGroup(this, "ChatLogGroup", {
      logGroupName: "/aws/lambda/snow-hermit-chat",
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const chatFn = new lambda.Function(this, "ChatFunction", {
      functionName: "snow-hermit-chat",
      description: "Bedrock Nova chat assistant for Snow Hermit Manali-Keylong corridor",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "handler.lambda_handler",
      code: lambda.Code.fromAsset(chatDir),
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      logGroup: chatLogGroup,
      environment: {
        TABLE_NAME: segmentsTable.tableName,
        BEDROCK_MODEL_ID: "apac.amazon.nova-micro-v1:0",
        PREDICT_FUNCTION_NAME: predictFn.functionName,
      },
    });

    segmentsTable.grantReadData(chatFn);
    predictFn.grantInvoke(chatFn);
    chatFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "InvokeBedrockChat",
        effect: iam.Effect.ALLOW,
        actions: ["bedrock:InvokeModel"],
        resources: [
          "arn:aws:bedrock:*::foundation-model/amazon.nova-micro-v1:0",
          "arn:aws:bedrock:*::foundation-model/amazon.nova-lite-v1:0",
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/*`,
        ],
      })
    );

    // 6b. Lambda "subscribe" (email sign-up for red-segment alerts, no login)
    const subscribeLogGroup = new logs.LogGroup(this, "SubscribeLogGroup", {
      logGroupName: "/aws/lambda/snow-hermit-subscribe",
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const subscribeFn = new lambda.Function(this, "SubscribeFunction", {
      functionName: "snow-hermit-subscribe",
      description: "Subscribes an email address to the Snow Hermit red-segment alert topic",
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: "handler.lambda_handler",
      code: lambda.Code.fromAsset(subscribeDir),
      memorySize: 128,
      timeout: cdk.Duration.seconds(10),
      logGroup: subscribeLogGroup,
      environment: {
        ALERT_TOPIC_ARN: alertTopic.topicArn,
      },
    });

    subscribeFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "SubscribeToRedAlerts",
        effect: iam.Effect.ALLOW,
        actions: ["sns:Subscribe"],
        resources: [alertTopic.topicArn],
      })
    );

    // 7. API Gateway HTTP API (GET /segments, POST /chat, POST /subscribe)
    const httpApi = new apigwv2.HttpApi(this, "SnowHermitHttpApi", {
      apiName: "snow-hermit-api",
      description: "HTTP API serving Snow Hermit road segment predictions",
      corsPreflight: {
        allowHeaders: ["Content-Type"],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowOrigins: ["*"],
        maxAge: cdk.Duration.hours(1),
      },
    });

    httpApi.addRoutes({
      path: "/segments",
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration("ReadSegmentsIntegration", readFn),
    });

    httpApi.addRoutes({
      path: "/chat",
      methods: [apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration("ChatAssistantIntegration", chatFn),
    });

    httpApi.addRoutes({
      path: "/subscribe",
      methods: [apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration("SubscribeIntegration", subscribeFn),
    });

    // The endpoint is open (no login) and makes SNS email strangers a confirmation
    // message, so keep it tightly rate-limited. Applies to this route only.
    const defaultStage = httpApi.defaultStage?.node.defaultChild as apigwv2.CfnStage | undefined;
    if (defaultStage) {
      defaultStage.routeSettings = {
        "POST /subscribe": { throttlingBurstLimit: 5, throttlingRateLimit: 2 },
      };
    }

    // 8. Frontend S3 + CloudFront Distribution
    const frontendBucket = new s3.Bucket(this, "FrontendBucket", {
      bucketName: `snow-hermit-frontend-${this.account}-${this.region}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const frontendDistribution = new cloudfront.Distribution(this, "FrontendDistribution", {
      comment: "Snow Hermit frontend CloudFront distribution",
      defaultRootObject: "index.html",
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(frontendBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      },
    });

    new s3deploy.BucketDeployment(this, "DeployFrontend", {
      sources: [s3deploy.Source.asset(frontendPublicDir)],
      destinationBucket: frontendBucket,
      distribution: frontendDistribution,
      distributionPaths: ["/*"],
    });

    // Outputs
    new cdk.CfnOutput(this, "ModelBucketName", {
      value: modelBucket.bucketName,
      description: "S3 bucket where model.pkl and cutoffs.json are uploaded",
    });
    new cdk.CfnOutput(this, "TableName", {
      value: segmentsTable.tableName,
      description: "DynamoDB table storing road segment predictions",
    });
    new cdk.CfnOutput(this, "AlertTopicArn", {
      value: alertTopic.topicArn,
      description: "SNS topic that emails when a segment newly turns red",
    });
    new cdk.CfnOutput(this, "PredictFunctionName", {
      value: predictFn.functionName,
    });
    new cdk.CfnOutput(this, "ReadFunctionName", {
      value: readFn.functionName,
    });
    new cdk.CfnOutput(this, "ApiUrl", {
      value: httpApi.apiEndpoint,
      description: "Base URL of the HTTP API Gateway",
    });
    new cdk.CfnOutput(this, "SegmentsEndpoint", {
      value: `${httpApi.apiEndpoint}/segments`,
      description: "GET /segments endpoint URL",
    });
    new cdk.CfnOutput(this, "ChatEndpoint", {
      value: `${httpApi.apiEndpoint}/chat`,
      description: "POST /chat Bedrock assistant endpoint URL",
    });
    new cdk.CfnOutput(this, "SubscribeEndpoint", {
      value: `${httpApi.apiEndpoint}/subscribe`,
      description: "POST /subscribe red-alert email sign-up endpoint URL",
    });
    new cdk.CfnOutput(this, "FrontendUrl", {
      value: `https://${frontendDistribution.distributionDomainName}`,
      description: "CloudFront URL for Snow Hermit frontend",
    });
  }
}
