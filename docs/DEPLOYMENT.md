# Deploying Zuuvy Sites to AWS

A push to `main` runs `.github/workflows/deploy.yml`: tests → `ZsiteBase` →
database migration → `ZsiteServices` → smoke test. The infrastructure is AWS
CDK in `infra/`, and every run creates or updates whatever is missing — the
first run builds everything from nothing.

## What gets created

| Stack | Resources |
|---|---|
| `ZsiteBase` | Media bucket (pictures; `t/*` public-read, retained), SES domain identity for `zuuvy.site` (DKIM, MAIL FROM `mail.zuuvy.site`), VPC (2 AZs, no NAT), Aurora PostgreSQL 16 Serverless v2 (encrypted, TLS enforced, 7-day backups, deletion protection), Secrets Manager secrets (admin and app database passwords, the credential-sealing key — names generated, find them by the stack's Resources tab), ECS cluster, migration task |
| `ZsiteServices` | Application Load Balancer, ACM wildcard certificate for `zuuvy.site` + `*.zuuvy.site`, Route 53 records (apex, `*`, `studio`), Fargate services: studio ×1 (0.25 vCPU), renderer ×1–3 (0.5 vCPU, CPU autoscaling), worker ×1 on Fargate Spot, CloudWatch log groups, IAM access to Amazon Bedrock |

Rough running cost at the defaults: about $125/month (Aurora at 0.5 ACU
≈ $65, three small Fargate tasks with the worker on Spot ≈ $31, the load
balancer ≈ $18, public IPv4 addresses ≈ $18), plus Bedrock usage — all AWS
services, so startup credits apply.

The large lever left is the database: moving to a small fixed instance saves
≈ $50/month ("Moving off Aurora", below). `DB_MIN_ACU=0` is the other way, but
bots request pages every hour of the day, so in practice it would rarely pause. It
lets Aurora pause after 5 idle minutes, and the worker then backs off to
polling every 6 minutes while there is nothing to do, since any open
connection keeps the database awake. The price: the first request after a
pause — a storefront visitor's, too — waits ~15s, and a job queued in a quiet
spell (an order to Zuuvy, an email) can wait up to 6 minutes.

## GitHub: what to store

**No secrets.** AWS access is by OIDC federation — GitHub proves the job is
this repository's `production` environment and AWS hands it short-lived
credentials. Application secrets (database passwords, the credential-sealing
key) are generated inside AWS Secrets Manager by the stacks and never pass
through GitHub.

Create an environment: **Settings → Environments → New environment →
`production`**. Under *Deployment branches and tags*, allow only `main`.
Optionally add required reviewers to approve each deploy. Then add these
**environment variables** (not secrets — none of them is sensitive):

| Variable | Example | What |
|---|---|---|
| `AWS_ACCOUNT_ID` | `123456789012` | The AWS account to deploy into |
| `AWS_REGION` | `ap-south-1` | Region for everything (Mumbai) |
| `AWS_DEPLOY_ROLE_ARN` | `arn:aws:iam::123456789012:role/zsite-github-deploy` | Output of the bootstrap stack (step 2 below) |
| `PLATFORM_DOMAIN` | `zuuvy.site` | The platform domain |
| `HOSTED_ZONE_ID` | `Z0123456789ABCDEFGHIJ` | Route 53 hosted zone of that domain (used once `DOMAIN_READY=true`) |
| `DNS_PROVIDER` | *(optional)* `external` | DNS stays at the registrar; needs `CERTIFICATE_ARN`. See "Keeping DNS at the registrar" |
| `CERTIFICATE_ARN` | *(optional)* `arn:aws:acm:ap-south-1:…` | An issued ACM certificate for `zuuvy.site` + `*.zuuvy.site` |
| `DOMAIN_READY` | *(optional)* `true` | Set once `zuuvy.site`'s nameservers point at the Route 53 zone. Until then (unset) the studio and sites are served on CloudFront `*.cloudfront.net` addresses — see "Before the domain is ready" |
| `ZSITE_AI_PROVIDER` | *(optional)* `anthropic` | Claude with an API key instead of Bedrock; needs the secret described below |
| `ZSITE_AI_MODEL` | *(optional)* `apac.amazon.nova-pro-v1:0` | Bedrock model for AI edits; empty = that default. Any Bedrock model with tool use works, e.g. `global.anthropic.claude-sonnet-5` |
| `ZSITE_AI_FALLBACK_MODEL` | *(optional)* | Model used when `ZSITE_AI_MODEL` cannot be (not enabled, IAM, region); empty = `apac.amazon.nova-pro-v1:0`, `none` = off |
| `UNSPLASH_ACCESS_KEY` / `PEXELS_API_KEY` | *(optional, secrets)* | Stock-photo search in the editor's design kit (Unsplash first) |
| `ZSITE_MCP_SERVERS` | *(optional, secret)* | Remote MCP servers for the editor, JSON `[{"name","url","headers"?,"tools"?}]` (streamable HTTP) |
| `ZSITE_IMAGE_MODEL` | *(optional)* `global.amazon.nova-2-omni-v1:0` | Bedrock image model for AI pictures (Nova Canvas is Legacy) |
| `ZSITE_IMAGE_REGION` | *(optional)* `ap-south-1` | Region the image model is called from; empty = the stack's |
| `EMAIL_ENABLED` | *(optional)* `true` | Send email through SES. Leave unset until the DKIM records are in and SES production access is granted — see "Email" |
| `DB_MIN_ACU` | *(optional)* `0.5` | Aurora minimum capacity; `0` pauses when idle and slows the worker's idle polling (see the cost note above) |
| `RENDERER_MIN` / `RENDERER_MAX` | *(optional)* `1` / `3` | Renderer task floor and ceiling; `RENDERER_MIN=2` keeps a spare so one task dying is not a minute of 503s |
| `DATABASE` | *(optional)* `aurora` | Which database serves: `aurora`, `prepare` or `instance` — see "Moving off Aurora" |
| `DB_ENGINE_VERSION` | *(optional)* `16.11` | Aurora PostgreSQL version. AWS retires old minor versions; list what the region offers with `aws rds describe-db-engine-versions --engine aurora-postgresql --region ap-south-1 --query "DBEngineVersions[].EngineVersion"` |

### AI editing with a Claude API key

1. GitHub → Settings → Environments → `production` → add the **secret**
   `ANTHROPIC_API_KEY` (a secret, not a variable: variables are readable).
2. GitHub variables: set `ZSITE_AI_PROVIDER` to `anthropic`, and delete
   `ZSITE_AI_MODEL` and `ZSITE_AI_FALLBACK_MODEL` if they name Bedrock models
   (empty = `claude-opus-5`).
3. Deploy. The pipeline hands the key to CloudFormation as a hidden parameter,
   which keeps it in AWS Secrets Manager; only the studio and worker get it.

To change the key, update the GitHub secret and deploy a new commit (services
read the key when they start, and a new commit restarts them).

Pictures (`ZSITE_IMAGE_MODEL`) still use Bedrock. To go back, clear
`ZSITE_AI_PROVIDER` and deploy.

## AWS: one-time setup (about 15 minutes, in the console)

1. **Hosted zone for `zuuvy.site`.** Route 53 → Hosted zones. If the domain
   was registered through Route 53 the zone already exists; otherwise create
   it and set the four NS records at your registrar. Copy the **Hosted zone
   ID** → `HOSTED_ZONE_ID`. The certificate cannot validate until the domain
   resolves through this zone.
2. **Deploy role.** CloudFormation → Create stack → Upload
   `infra/bootstrap/github-oidc.yaml` → stack name `zsite-github`. Keep the
   defaults (org `zuuvy-in`, repo `zuuvy_studio`, environment `production`,
   and the organisation's and repository's numeric ids — this organisation
   sends GitHub's ID-pinned subject, `repo:zuuvy-in@309228253/zuuvy_studio@1390232775:…`);
   set `CreateOidcProvider` to `false` only if IAM → Identity providers
   already lists `token.actions.githubusercontent.com`. Copy the
   **DeployRoleArn** output → `AWS_DEPLOY_ROLE_ARN`.
3. **CDK bootstrap.** Open **CloudShell** in `ap-south-1` and run:
   ```bash
   npx -y aws-cdk@2 bootstrap aws://<ACCOUNT_ID>/ap-south-1
   ```
   This creates the roles and asset buckets CDK deploys through; the deploy
   role only assumes those roles and holds no broad permissions itself.
4. **Bedrock.** Nothing to enable: serverless models (Amazon Nova included)
   switch on for the account the first time they are invoked. To check before
   the first AI edit, open Amazon Nova Pro in the Bedrock playground in
   `ap-south-1` and send one message. "Operation not allowed" there means AWS
   has not opened Bedrock to the account yet (new accounts can be held back,
   like CloudFront) — open a Support case under Account and billing.

## Keeping DNS at the registrar (Hostinger)

No nameserver change and no CloudFront needed — the load balancer serves
`studio.zuuvy.site` and `<name>.zuuvy.site` over HTTPS with a certificate you
request once:

1. **ACM (Mumbai, `ap-south-1`) → Request certificate → public.** Names:
   `zuuvy.site` and `*.zuuvy.site`; DNS validation. Open it and copy the
   **CNAME name** and **CNAME value** shown (one record covers both names).
2. **Hostinger → DNS zone for zuuvy.site → add a CNAME** with that name (the
   part before `.zuuvy.site`) and value. Within minutes to an hour the
   certificate shows **Issued**. Copy its **ARN**.
3. **GitHub variables:** `DOMAIN_READY=true`, `DNS_PROVIDER=external`,
   `CERTIFICATE_ARN=<the ARN>`. Re-run the workflow.
4. The deploy prints the **load balancer DNS name**. At Hostinger add two
   CNAMEs pointing at it: `studio` and `*`. (The bare `zuuvy.site` stays
   wherever it points now.)

Moving the nameservers to Route 53 later: set `DNS_PROVIDER` back to empty
(Route 53), remove `CERTIFICATE_ARN`, redeploy.

## After the first deploy

**The superadmin.** The migration task runs `scripts/create-superadmin.ts`
every deploy: it creates `rishav@zuuvy.in` if missing and makes it a platform
superadmin. The first time, the generated password is printed **once** in
the "Migrate the database" step of the workflow log — sign in at
`https://studio.zuuvy.site/login`, then open **Platform admin** in the
sidebar to add more admins. (Locally: `npm run admin:create`.)

**Pictures.** Generated with Amazon Nova 2 Omni through its global inference
profile. Bedrock console (ap-south-1) → Quotas → *Nova 2 Omni, Global
cross-region*: request requests- and tokens-per-minute (new accounts start at
0). Until then "Create picture" shows AWS's refusal. Nova Canvas is Legacy:
accounts that have not used it in 30 days are refused.
If the account has *account-level* S3 Block Public Access switched on, the
media bucket's public-read policy is refused — turn that setting off for the
account or pictures will not display.

**Email (SES).**
1. The deploy prints four or five records under "Email DNS records" (also the
   `ZsiteBase` outputs `EmailDkim1..3`, `EmailMailFromMx`, `EmailMailFromSpf`,
   `EmailDmarc`). Add them at Hostinger: three DKIM CNAMEs, an MX and a TXT on
   `mail`, and the DMARC TXT on `_dmarc`.
2. SES console (ap-south-1) → Identities → `zuuvy.site` shows **Verified**
   within an hour of the records appearing.
3. New accounts are in the SES **sandbox** (mail only to verified addresses).
   SES → Account dashboard → **Request production access**: transactional,
   "welcome and order-alert emails to businesses that sign up at
   studio.zuuvy.site", expected volume.
4. Set `EMAIL_ENABLED=true` and redeploy. Until then emails are logged by the
   worker instead of sent.

**Custom domains** need nothing more: the `*` record at Hostinger already
sends `domains.zuuvy.site` to the load balancer, and the worker handles each
domain's certificate. The listener takes 25 certificates by default — raise
*Certificates per Application Load Balancer* in Service Quotas before you pass
about 20 connected domains.

## Before the domain is ready

This mode needs CloudFront, which **new AWS accounts cannot use until AWS
Support verifies them** ("Your account must be verified before you can add
new CloudFront resources"). Open a case under Account and billing if you hit
that — or use the registrar-DNS mode above instead.

With `DOMAIN_READY` unset, nothing waits on DNS: the services stack puts two
CloudFront distributions (HTTPS on their own `*.cloudfront.net` names) in
front of the load balancer instead of the certificate and Route 53 records.

- The deploy job prints both addresses, and the studio address is the
  environment URL on the run's page.
- A site is viewed at `<storefront address>/?site=<name>` — the choice is kept
  in a cookie, so links within the site work. The studio's "live" links use
  this form automatically.
- CloudFront waits at most 60 seconds for an answer; an AI edit that takes
  longer shows a 504, though the version is still saved.

When the nameservers move to Route 53, set `DOMAIN_READY=true` and re-run the
workflow: the certificate is issued, `studio.zuuvy.site` and
`<name>.zuuvy.site` start answering, and the CloudFront distributions are
removed. Nothing in the database changes.

## First deploy

Merge to `main` (or push the first commit to it). The first run takes about
30–40 minutes — most of it Aurora creation and certificate validation. Then:

- `https://studio.zuuvy.site/signup` — create the first business account.
- Sites appear at `https://<name>.zuuvy.site`.
- Pull requests run the tests, the builds and `cdk synth`, and never deploy.

## Operating it

- **Logs:** CloudWatch → Log groups → `ZsiteServices-StudioLogs…`,
  `…RendererLogs…`, `…WorkerLogs…`, and `ZsiteBase-MigrateLogs…`.
- **A failed deploy** rolls back on its own: ECS's deployment circuit breaker
  returns the services to the last healthy task definition, and CloudFormation
  rolls back the stack.
- **A failed migration** stops the pipeline before any service changes; its
  log is printed in the job.
- **Database access** for debugging: ECS Exec into a worker task, or a
  temporary bastion. The database has no public endpoint.
- **Deleting everything:** the database has deletion protection and snapshots
  on delete; the `zsite/app` secret is retained. Disable protection
  deliberately before `cdk destroy`.

## Moving off Aurora

`DATABASE` moves the data from Aurora to a `db.t4g.micro` RDS PostgreSQL
instance (≈ $17/month instead of ≈ $67). Take the steps in order:

1. **Prepare.** Set the variable `DATABASE=prepare` and deploy. The instance and
   the copy task appear; Aurora still serves.
2. **Rehearse.** Run the copy task (`CopyTaskDefinitionArn` in the stack's
   outputs, same subnets and security group as the migration task). It recreates
   the instance's database from Aurora and compares every table. Aurora is only read.
3. **Cut over, at a quiet time.** First stop the worker (set its service's desired
   count to 0 and wait for the task to end): a job caught half-way could not be
   marked done and would run again on the new database, sending an order twice.
   Check the count is back to 1 after the deploy. Then run the copy task with `FINAL=1` in its
   environment. That first makes Aurora read-only, so sites keep loading but
   sign-ins, orders and edits fail until the switch is finished. The task fails
   if any table differs. Then set `DATABASE=instance` and deploy.
4. **Remove Aurora** in a later change, after a week or so without trouble.

To undo step 3 before the switch, run on Aurora, as `zsite_admin`:
`set default_transaction_read_only = off; alter database zsite reset default_transaction_read_only;`
(the first statement matters: the setting applies to your session too). To go back after the
switch, do the same and set `DATABASE=prepare`; anything written to the instance
in the meantime stays there and must be copied by hand. Never go from
`instance` straight to `aurora`: that asks CloudFormation to delete the instance.
