import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

export class GeomagneticStormStack extends cdk.Stack {
  public readonly bucket: s3.Bucket;
  public readonly handler: lambda.Function;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    this.bucket = new s3.Bucket(this, 'DataBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const lambdaAssetDir = path.resolve(import.meta.dir, '../../build/lambda');

    this.handler = new lambda.Function(this, 'GeomagneticStormFunction', {
      runtime: lambda.Runtime.PROVIDED_AL2023,
      architecture: lambda.Architecture.X86_64,
      handler: 'bootstrap',
      code: lambda.Code.fromAsset(lambdaAssetDir),
      memorySize: 2048,
      timeout: cdk.Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        BUCKET_NAME: this.bucket.bucketName,
        DB_KEY: 'db.sqlite',
      },
    });

    this.bucket.grantReadWrite(this.handler);

    new cdk.CfnOutput(this, 'BucketName', {
      value: this.bucket.bucketName,
    });

    new cdk.CfnOutput(this, 'FunctionName', {
      value: this.handler.functionName,
    });

    new cdk.CfnOutput(this, 'FunctionArn', {
      value: this.handler.functionArn,
    });
  }
}
