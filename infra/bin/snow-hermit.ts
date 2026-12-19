#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { SnowHermitStack } from "../lib/snow-hermit-stack.js";

const app = new cdk.App();

new SnowHermitStack(app, "SnowHermitStack", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT || "674644397737",
    region: process.env.CDK_DEFAULT_REGION || "ap-south-1",
  },
  description: "Snow Hermit snow-struck mountain road prediction backend",
});
