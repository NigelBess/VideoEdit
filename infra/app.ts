import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';

/**
 * Browser -> CloudFront -> S3.
 *
 * The editor is a static page: everything (media, the project, the export) stays in the
 * visitor's browser, so there is no server side to deploy.
 */
class VideoEditStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Holds only build output, which every deploy rewrites, so it goes away with the stack.
    const bucket = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
    });

    // Uploads infra/site (made by `npm run site`) and clears the CDN's copies so the new version shows at once.
    // "no-cache" makes browsers ask whether their copy is still current before using it (a cheap check that
    // downloads nothing when it is); without it they guess, and keep showing an old version for hours.
    new s3deploy.BucketDeployment(this, 'DeploySite', {
      sources: [s3deploy.Source.asset(fileURLToPath(new URL('./site', import.meta.url)))],
      destinationBucket: bucket,
      cacheControl: [s3deploy.CacheControl.noCache()],
      distribution,
    });

    new cdk.CfnOutput(this, 'SiteUrl', { value: `https://${distribution.distributionDomainName}` });
  }
}

const app = new cdk.App();
new VideoEditStack(app, 'VideoEdit', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
