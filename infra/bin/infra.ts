#!/usr/bin/env bun
import * as cdk from 'aws-cdk-lib';
import { GeomagneticStormStack } from '../lib/geomagnetic-storm-stack';

const app = new cdk.App();

new GeomagneticStormStack(app, 'GeomagneticStormStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-2',
  },
});
