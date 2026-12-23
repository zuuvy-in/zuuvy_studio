/**
 * ZsiteBase: what the services stand on and what migrations need —
 * network, database, secrets, the ECS cluster, and the one-off migration task.
 * Deployed first; the pipeline then runs the migration task, then ZsiteServices.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CfnOutput, Duration, IgnoreMode, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecrAssets from "aws-cdk-lib/aws-ecr-assets";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as rds from "aws-cdk-lib/aws-rds";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ses from "aws-cdk-lib/aws-ses";
import * as secrets from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import type { DeployConfig } from "./config";

export const REPO_ROOT = join(import.meta.dirname, "../..");
export const DB_NAME = "zsite";
const DB_ADMIN_USER = "zsite_admin";

export class BaseStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly appSecurityGroup: ec2.SecurityGroup;
  readonly db: rds.DatabaseCluster;
  /** The database that serves, per cfg.database. */
  readonly dbHost: string;
  readonly dbPort: number;
  readonly appDbSecret: secrets.Secret;
  readonly appSecrets: secrets.Secret;
  readonly cluster: ecs.Cluster;
  readonly toolsImage: ecs.ContainerImage;
  readonly assets: s3.Bucket;
  readonly emailIdentity: ses.EmailIdentity;

  /** Fixed rather than looked up, so synthesis needs no AWS credentials. */
  override get availabilityZones(): string[] {
    return [`${this.region}a`, `${this.region}b`];
  }

  constructor(scope: Construct, id: string, cfg: DeployConfig, props?: StackProps) {
    super(scope, id, props);

    // Two AZs; public subnets for tasks and the balancer, isolated ones for the
    // database. No NAT gateways: tasks get public IPs behind a security group
    // that admits only the balancer, which saves ~$65/month of NAT for no loss.
    this.vpc = new ec2.Vpc(this, "Vpc", {
      // Named rather than looked up, so synthesis needs no AWS credentials.
      availabilityZones: [`${cfg.region}a`, `${cfg.region}b`],
      natGateways: 0,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "db", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    this.appSecurityGroup = new ec2.SecurityGroup(this, "AppSg", {
      vpc: this.vpc,
      description: "Zuuvy Sites deploy-time migration task",
    });
    const dbSg = new ec2.SecurityGroup(this, "DbSg", { vpc: this.vpc, description: "Zuuvy Sites database" });
    // Any task in the VPC may try to connect; it still needs a password and TLS.
    // (A security-group reference would tie this stack to the services stack's
    // groups in a cycle, and the database sits in subnets with no internet route.)
    dbSg.addIngressRule(ec2.Peer.ipv4(this.vpc.vpcCidrBlock), ec2.Port.tcp(5432), "Postgres from inside the VPC");

    const engine = rds.DatabaseClusterEngine.auroraPostgres({
      version: rds.AuroraPostgresEngineVersion.of(cfg.dbEngineVersion, cfg.dbEngineVersion.split(".")[0]!),
    });
    // TLS is mandatory at the server, not just requested by the client.
    const params = new rds.ParameterGroup(this, "DbParams", {
      engine,
      parameters: { "rds.force_ssl": "1" },
    });

    this.db = new rds.DatabaseCluster(this, "Db", {
      engine,
      // Secret names are generated, not fixed: a deleted secret keeps its name
      // reserved for days, and a retained one keeps it for ever, so a fixed name
      // makes the next create after any rollback fail. Services find them by ARN.
      credentials: rds.Credentials.fromGeneratedSecret(DB_ADMIN_USER),
      defaultDatabaseName: DB_NAME,
      writer: rds.ClusterInstance.serverlessV2("writer"),
      serverlessV2MinCapacity: cfg.dbMinAcu,
      serverlessV2MaxCapacity: cfg.dbMaxAcu,
      // Only meaningful at DB_MIN_ACU=0: pause after the shortest idle Aurora allows.
      // Any open connection holds it awake, which is why the worker backs off (see ServicesStack).
      ...(cfg.dbMinAcu === 0 ? { serverlessV2AutoPauseDuration: Duration.minutes(5) } : {}),
      vpc: this.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSg],
      parameterGroup: params,
      storageEncrypted: true,
      backup: { retention: Duration.days(7) },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.SNAPSHOT,
    });

    // The small fixed-size instance that replaces Aurora: the data is tens of
    // megabytes and Aurora's floor costs several times as much. See "Moving off
    // Aurora" in docs/DEPLOYMENT.md for the order of the steps.
    let instance: rds.DatabaseInstance | undefined;
    if (cfg.database !== "aurora") {
      const pgEngine = rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.of("16.13", "16") });
      instance = new rds.DatabaseInstance(this, "DbInstance", {
        engine: pgEngine,
        instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
        credentials: rds.Credentials.fromGeneratedSecret(DB_ADMIN_USER),
        databaseName: DB_NAME,
        allocatedStorage: 20,
        maxAllocatedStorage: 100,
        storageType: rds.StorageType.GP3,
        vpc: this.vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        securityGroups: [dbSg],
        parameterGroup: new rds.ParameterGroup(this, "DbInstanceParams", { engine: pgEngine, parameters: { "rds.force_ssl": "1" } }),
        storageEncrypted: true,
        backupRetention: Duration.days(7),
        deletionProtection: true,
        removalPolicy: RemovalPolicy.SNAPSHOT,
      });
    }
    const serving =
      cfg.database === "instance" && instance
        ? { host: instance.instanceEndpoint.hostname, port: instance.instanceEndpoint.port, admin: instance.secret! }
        : { host: this.db.clusterEndpoint.hostname, port: this.db.clusterEndpoint.port, admin: this.db.secret! };
    this.dbHost = serving.host;
    this.dbPort = serving.port;
    // Keep both addresses exported whichever one serves. This stack deploys before
    // ZsiteServices, and CloudFormation refuses to drop an export still in use.
    for (const e of [this.db.clusterEndpoint, ...(instance ? [instance.instanceEndpoint] : [])]) {
      this.exportValue(e.hostname);
      this.exportValue(e.port);
    }

    // The application's own login (Row-Level Security binds it; see 0001_init.sql).
    this.appDbSecret = new secrets.Secret(this, "AppDbSecret", {
      description: "Zuuvy Sites: password for the zsite_app database role",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: "zsite_app" }),
        generateStringKey: "password",
        excludePunctuation: true,
        passwordLength: 40,
      },
    });

    // Seals integration credentials at rest (packages/platform/src/secrets.ts).
    // Rotating it means re-sealing stored credentials, so it is never rotated automatically.
    this.appSecrets = new secrets.Secret(this, "AppSecrets", {
      description: "Zuuvy Sites application secrets (SECRETS_KEY seals integration credentials)",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({}),
        generateStringKey: "SECRETS_KEY",
        excludePunctuation: true,
        passwordLength: 48,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    this.cluster = new ecs.Cluster(this, "Cluster", {
      vpc: this.vpc,
      clusterName: "zsite",
      // FARGATE_SPOT for the worker: ~70% cheaper, and an interrupted job is just retried from the outbox.
      enableFargateCapacityProviders: true,
    });

    this.toolsImage = ecs.ContainerImage.fromAsset(REPO_ROOT, {
      file: "infra/docker/tools.Dockerfile",
      platform: ecrAssets.Platform.LINUX_AMD64,
      ignoreMode: IgnoreMode.DOCKER,
    });

    const migrateLogs = new logs.LogGroup(this, "MigrateLogs", { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
    const migrate = new ecs.FargateTaskDefinition(this, "MigrateTask", { cpu: 512, memoryLimitMiB: 1024 });
    migrate.addContainer("migrate", {
      image: this.toolsImage,
      command: ["npx", "tsx", "scripts/deploy-migrate.ts"],
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "migrate", logGroup: migrateLogs }),
      environment: {
        DB_HOST: serving.host,
        DB_PORT: String(serving.port),
        DB_NAME,
        DB_SSL: "1",
        DB_ADMIN_USER,
        // The premade sites are seeded here too (only missing ones); photos need the library key.
        ...(cfg.unsplashKey ? { UNSPLASH_ACCESS_KEY: cfg.unsplashKey } : {}),
        ...(cfg.showcaseSeed ? { SHOWCASE_SEED: cfg.showcaseSeed } : {}),
      },
      secrets: {
        DB_ADMIN_PASSWORD: ecs.Secret.fromSecretsManager(serving.admin, "password"),
        DB_APP_PASSWORD: ecs.Secret.fromSecretsManager(this.appDbSecret, "password"),
      },
    });

    // Copies Aurora into the instance (scripts/copy-database.sh). Only while Aurora
    // serves: it replaces the instance's contents, so it must not exist afterwards.
    if (cfg.database === "prepare" && instance) {
      const copy = new ecs.FargateTaskDefinition(this, "CopyTask", { cpu: 512, memoryLimitMiB: 1024 });
      copy.addContainer("copy", {
        image: ecs.ContainerImage.fromRegistry("public.ecr.aws/docker/library/postgres:16"),
        entryPoint: ["bash", "-c"],
        command: [readFileSync(join(REPO_ROOT, "scripts/copy-database.sh"), "utf8")],
        logging: ecs.LogDrivers.awsLogs({ streamPrefix: "copy", logGroup: migrateLogs }),
        environment: {
          DB_NAME,
          DB_ADMIN_USER,
          SRC_HOST: this.db.clusterEndpoint.hostname,
          SRC_PORT: String(this.db.clusterEndpoint.port),
          DST_HOST: instance.instanceEndpoint.hostname,
          DST_PORT: String(instance.instanceEndpoint.port),
          PGSSLMODE: "require",
        },
        secrets: {
          SRC_PASSWORD: ecs.Secret.fromSecretsManager(this.db.secret!, "password"),
          DST_PASSWORD: ecs.Secret.fromSecretsManager(instance.secret!, "password"),
        },
      });
      new CfnOutput(this, "CopyTaskDefinitionArn", { value: copy.taskDefinitionArn });
    }

    // Pictures for the media library. Objects under t/<tenant>/ are public
    // (a website's images are), keys are unique per upload so a cached URL
    // never shows different bytes, and the bucket outlives the stack.
    this.assets = new s3.Bucket(this, "Assets", {
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      blockPublicAccess: new s3.BlockPublicAccess({
        blockPublicAcls: true,
        ignorePublicAcls: true,
        blockPublicPolicy: false,
        restrictPublicBuckets: false,
      }),
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      cors: [{ allowedMethods: [s3.HttpMethods.GET], allowedOrigins: ["*"], maxAge: 86400 }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.assets.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        principals: [new iam.AnyPrincipal()],
        resources: [this.assets.arnForObjects("t/*")],
      }),
    );

    // Email from the platform domain (alerts@, no-reply@). With DNS in Route 53
    // the DKIM and MAIL FROM records are written here; with DNS at the
    // registrar they are printed as outputs to add there by hand.
    const zone =
      cfg.domainReady && cfg.dnsProvider === "route53" && cfg.hostedZoneId
        ? route53.HostedZone.fromHostedZoneAttributes(this, "Zone", { hostedZoneId: cfg.hostedZoneId, zoneName: cfg.domain })
        : undefined;
    this.emailIdentity = new ses.EmailIdentity(this, "EmailDomain", {
      identity: zone ? ses.Identity.publicHostedZone(zone) : ses.Identity.domain(cfg.domain),
      mailFromDomain: `mail.${cfg.domain}`,
    });
    if (!zone) {
      this.emailIdentity.dkimRecords.forEach((r, i) => {
        new CfnOutput(this, `EmailDkim${i + 1}`, { value: `CNAME ${r.name} -> ${r.value}`, description: "Add at the registrar for SES DKIM" });
      });
      new CfnOutput(this, "EmailMailFromMx", { value: `MX mail.${cfg.domain} -> 10 feedback-smtp.${this.region}.amazonses.com` });
      new CfnOutput(this, "EmailMailFromSpf", { value: `TXT mail.${cfg.domain} -> "v=spf1 include:amazonses.com ~all"` });
      new CfnOutput(this, "EmailDmarc", { value: `TXT _dmarc.${cfg.domain} -> "v=DMARC1; p=none; rua=mailto:dmarc@${cfg.domain}"` });
    }

    // What the pipeline needs to run the migration task.
    new CfnOutput(this, "ClusterName", { value: this.cluster.clusterName });
    new CfnOutput(this, "MigrateTaskDefinitionArn", { value: migrate.taskDefinitionArn });
    new CfnOutput(this, "MigrateSubnets", { value: this.vpc.publicSubnets.map((s) => s.subnetId).join(",") });
    new CfnOutput(this, "MigrateSecurityGroup", { value: this.appSecurityGroup.securityGroupId });
    new CfnOutput(this, "MigrateLogGroup", { value: migrateLogs.logGroupName });
  }
}
