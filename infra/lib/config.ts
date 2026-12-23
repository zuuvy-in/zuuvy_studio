/**
 * Deploy-time settings. Everything comes from the environment the CDK runs
 * in — GitHub repository *variables* in CI (see docs/DEPLOYMENT.md), your
 * shell locally. None of these are secrets: application secrets are generated
 * inside AWS Secrets Manager by the stacks and never pass through CI.
 */
export type DeployConfig = {
  account: string;
  region: string;
  domain: string;
  hostedZoneId: string;
  /** The domain's nameservers are on the Route 53 zone, so certificates can validate. */
  domainReady: boolean;
  /** Who serves the domain's DNS: "route53" (records written by the stack) or "external" (added by hand at the registrar). */
  dnsProvider: "route53" | "external";
  /** An ACM certificate issued outside the stack — required with external DNS. */
  certificateArn: string;
  studioHost: string;
  appVersion: string;
  /** "bedrock" (the task role) or "anthropic" (Claude; the API key is the ZsiteServices parameter AnthropicApiKey). */
  aiProvider: "bedrock" | "anthropic";
  aiModel: string;
  aiFallbackModel: string;
  unsplashKey: string;
  pexelsKey: string;
  mcpServers: string;
  imageGeneration: string;
  importHosts: string;
  /** "0" stops the deploy seeding the premade sites. */
  showcaseSeed: string;
  zuuvyApiUrl: string;
  /** Aurora PostgreSQL engine version; must be one the region offers. */
  dbEngineVersion: string;
  dbMinAcu: number;
  dbMaxAcu: number;
  /**
   * Which database serves: "aurora"; "prepare" (Aurora serves, the small instance and the
   * copy task exist beside it); "instance" (the small instance serves, Aurora kept for rollback).
   */
  database: "aurora" | "prepare" | "instance";
  /** Renderer task floor and ceiling for CPU autoscaling. */
  rendererMin: number;
  rendererMax: number;
  /** Send email through SES. Off until the domain's DKIM records are in and SES has left the sandbox. */
  emailEnabled: boolean;
  /** Bedrock image model and the region it is called from. */
  imageModel: string;
  imageRegion: string;
};

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set — see docs/DEPLOYMENT.md`);
  return v;
}

export function loadConfig(): DeployConfig {
  const domain = process.env.PLATFORM_DOMAIN || "zuuvy.site";
  const dnsProvider = process.env.DNS_PROVIDER === "external" ? "external" : "route53";
  if (process.env.DOMAIN_READY === "true") {
    if (dnsProvider === "route53" && !process.env.HOSTED_ZONE_ID) {
      throw new Error("DOMAIN_READY=true with Route 53 DNS needs HOSTED_ZONE_ID — see docs/DEPLOYMENT.md");
    }
    if (dnsProvider === "external" && !process.env.CERTIFICATE_ARN) {
      throw new Error("DNS_PROVIDER=external needs CERTIFICATE_ARN (an issued ACM certificate) — see docs/DEPLOYMENT.md");
    }
  }
  const database = process.env.DATABASE || "aurora";
  if (database !== "aurora" && database !== "prepare" && database !== "instance") {
    throw new Error(`DATABASE must be aurora, prepare or instance, not "${database}" — see docs/DEPLOYMENT.md`);
  }
  return {
    account: process.env.CDK_DEFAULT_ACCOUNT || required("AWS_ACCOUNT_ID"),
    region: process.env.CDK_DEFAULT_REGION || process.env.AWS_REGION || "ap-south-1",
    domain,
    hostedZoneId: process.env.HOSTED_ZONE_ID || "",
    domainReady: process.env.DOMAIN_READY === "true",
    dnsProvider,
    certificateArn: process.env.CERTIFICATE_ARN || "",
    studioHost: `${process.env.STUDIO_SUBDOMAIN || "studio"}.${domain}`,
    appVersion: process.env.APP_VERSION || "local",
    aiProvider: process.env.ZSITE_AI_PROVIDER === "anthropic" ? "anthropic" : "bedrock",
    aiModel: process.env.ZSITE_AI_MODEL || "",
    // Used when aiModel cannot be (not enabled, IAM); empty = the provider default, "none" = off.
    aiFallbackModel: process.env.ZSITE_AI_FALLBACK_MODEL || "",
    // The editor's design helpers: stock photo keys and remote MCP servers (JSON). From
    // GitHub secrets; they land in the task definition's environment.
    unsplashKey: process.env.UNSPLASH_ACCESS_KEY || "",
    pexelsKey: process.env.PEXELS_API_KEY || "",
    mcpServers: process.env.ZSITE_MCP_SERVERS || "",
    // Picture generation is off unless "1"; hosts save_image may copy from (default: Icons8).
    imageGeneration: process.env.ZSITE_IMAGE_GENERATION || "",
    importHosts: process.env.ZSITE_IMPORT_HOSTS || "",
    // The migration task seeds missing premade sites unless this is "0".
    showcaseSeed: process.env.SHOWCASE_SEED || "",
    zuuvyApiUrl: process.env.ZUUVY_API_URL || "https://api.zuuvy.in",
    // AWS retires old minor versions (16.6 was already gone in ap-south-1), so
    // this is a variable: `aws rds describe-db-engine-versions --engine
    // aurora-postgresql --query "DBEngineVersions[].EngineVersion"` lists what exists.
    // Changing it on a running cluster performs an in-place upgrade.
    dbEngineVersion: process.env.DB_ENGINE_VERSION || "16.11",
    // Aurora Serverless v2 capacity. 0 lets the database pause when idle (a
    // cold start of ~15s on the first request); 0.5 keeps it warm.
    // `||`, not `??`: an unset GitHub variable arrives as "", which must mean the default.
    dbMinAcu: Number(process.env.DB_MIN_ACU || 0.5),
    dbMaxAcu: Number(process.env.DB_MAX_ACU || 4),
    database,
    // One renderer is enough at today's traffic; autoscaling adds more on CPU.
    // RENDERER_MIN=2 buys a spare for a task that dies (ECS replaces one in about a minute).
    rendererMin: Number(process.env.RENDERER_MIN || 1),
    rendererMax: Number(process.env.RENDERER_MAX || 3),
    emailEnabled: process.env.EMAIL_ENABLED === "true" || process.env.EMAIL_ENABLED === "1",
    // Nova 2 Omni through its global inference profile, called from the stack's region.
    imageModel: process.env.ZSITE_IMAGE_MODEL || "global.amazon.nova-2-omni-v1:0",
    imageRegion: process.env.ZSITE_IMAGE_REGION || process.env.CDK_DEFAULT_REGION || process.env.AWS_REGION || "ap-south-1",
  };
}
