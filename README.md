# OpenClaw AWS ChatOps

## Table of Contents

- [Overview](#openclaw-aws-chatops)
- [Architecture](#architecture)
- [Key Design Decisions](#key-design-decisions)
- [Tool Inventory](#tool-inventory)
- [Project Structure](#project-structure)
- [Prerequisites](#prerequisites)
- [Deployment](#deployment)
- [Operations](#operations)
- [Security](#security)
  - [Defense in Depth](#defense-in-depth)
  - [Network Isolation](#network-isolation)
  - [Authentication](#authentication)
  - [Gateway Security](#gateway-security)
  - [Recommendations for Production](#recommendations-for-production)
- [Example Prompts](#example-prompts)

---

An AI operations analyst that lives inside your VPC. It crawls your entire AWS account into
a live dependency graph and answers questions in plain English:

> *"What are the downstream dependencies of this ECS service?"*
> *"What breaks if I take down this subnet?"*
> *"Which resources have no encryption at rest?"*

- **Infrastructure Graph** — Crawls EC2, ECS, Lambda, RDS, S3, IAM, VPC, and more into a
  queryable dependency map. Ask about any resource and get its full upstream/downstream chain,
  blast radius, network path, and current security posture — all from the graph.
- **Security & Compliance** — Surface attack vectors, open security groups, unencrypted
  resources, single points of failure, and orphaned resources. No agents to install — it
  reads your account's topology and tells you what's exposed.
- **Well-Architected Reviews** — WA reviews are notoriously time-consuming. This AI already
  understands your infrastructure from the graph — it auto-populates answers by pillar based
  on what's actually deployed. Load your internal SOPs and runbooks into its knowledge base
  and it fills in the gaps that can't be read from the account (processes, procedures, team
  practices). Create workloads, snapshot milestones, and generate improvement plans.
- **Design vs Built** — Upload an architecture diagram and ask *"does my account match this
  design?"* The AI reads the diagram (multimodal vision), queries the live infrastructure
  graph, and reports what matches, what's missing, and what's drifted.
- **95 MCP Tools** — Compute, networking, storage, cost, SSM, tagging, monitoring, backup, and more.
  Read-only by default. Write operations require explicit confirmation.

Runs on ECS Fargate (ARM64 Graviton) with no NAT gateway and no agents to install.
Built and deployed entirely with CodeBuild and CloudFormation.

## Architecture

```
Internet → WAF (IP allowlist + managed rules)
         → CloudFront → Lambda@Edge (Cognito auth) → ALB → Fargate

         ┌─── Compute Subnets (air-gapped, no internet) ─────┐
         │  ECS: openclaw-gateway (:18789) → mcporter         │
         │    ├── knowledge → knowledge.openclaw.local:8001   │
         │    ├── ops       → ops.openclaw.local:8002         │
         │    └── graphmem  → graphmem.openclaw.local:8003    │
         │  EFS volume (.openclaw/ state)                     │
         │                                                    │
         │  ECS: mcp-knowledge (:8001)                        │
         │  6 tools → OpenSearch (via VPC endpoint)           │
         └────────────────────────────────────────────────────┘
         ┌─── Public Subnets (outbound 443 only, no inbound) ┐
         │  ECS: mcp-ops (:8002)                              │
         │  76 tools (12 categories) → AWS APIs via internet  │
         │  Hardened: drop ALL caps, read-only FS, no exec    │
         │                                                    │
         │  ECS: mcp-graphmem (:8003)                         │
         │  13 tools (3 categories) → In-memory infra graph   │
         │  Hardened: drop ALL caps, read-only FS, no exec    │
         └────────────────────────────────────────────────────┘

Cloud Map: openclaw.local (private DNS namespace)
DNS Firewall: allowlist *.amazonaws.com, deny all else
S3 Endpoint Policy: account-owned buckets only

Nested CFN: 1 parent + 5 children
  openclaw-master.yaml → 01-foundation → 02-data → 03-compute → 04-web → 05-observability

CodeBuild (ARM64): Builds 4 container images → ECR
VPC Endpoints: bedrock-runtime, ecr.api, ecr.dkr, logs, ssm, ssmmessages, s3(gw)
Model: Amazon Bedrock (configurable via OPENCLAW_MODEL env var)
```

## Key Design Decisions

- **Nested CloudFormation stacks** — 1 parent + 5 children. One command to deploy, one to delete.
- **ECS-native MCP hosting** — MCP servers run as separate ECS Fargate services with dedicated IAM task roles (least privilege).
- **Cloud Map service discovery** — Private DNS namespace (`openclaw.local`) enables the gateway to reach MCP services by DNS name.
- **mcporter** — Built-in MCP client discovers tools from Cloud Map DNS endpoints automatically.
- **CodeBuild for ARM64 builds** — No local Docker or Colima needed.
- **Fargate ARM64** — ~20% cheaper than x86, no EC2 to manage.
- **EFS for state** — persistent .openclaw/ across container restarts.

## Tool Inventory

95 MCP tools across three servers, connected via mcporter and Cloud Map DNS:

| Server | Port | Tools | Categories |
|--------|------|-------|------------|
| `mcp-ops` | 8002 | 76 | Compute (10), Monitoring (3), Cost (4), Storage (8), SSM (8), Network (7), Security (3), Audit (6), CloudFormation (1), Tagging (7), Well-Architected (16), Backup & Recovery (3) |
| `mcp-knowledge` | 8001 | 6 | search, index, get, delete, update, list_indices |
| `mcp-graphmem` | 8003 | 13 | Crawl (3), Analysis (5), Discovery (5) |

All write operations require explicit `confirm: true` parameter. See [docs/TOOLS.md](docs/TOOLS.md) for the full tool-by-tool reference.

**Agent persona** — The gateway runs **Claw**, an AI infrastructure operations specialist with a self-improving knowledge base (OpenSearch) and an in-memory infrastructure graph (graphology). Claw delegates deep-dive reviews to specialist sub-agents for security, cost, and compliance analysis.

## Project Structure

```
.
├── Dockerfile                          # Gateway container image
├── docker-entrypoint.sh                # Container startup script
├── docker-compose.test.yml              # Local development stack
├── agents/                             # Agent persona configuration
├── mcp-knowledge/                      # Knowledge RAG MCP server (6 tools)
├── mcp-ops/                            # Operations MCP server (76 tools)
│   └── tools/                          # 12 category modules
├── mcp-graphmem/                       # Infrastructure graph MCP server (13 tools)
│   └── tools/                          # 3 category modules
├── infrastructure/cloudformation/      # Nested CFN templates (1 parent + 5 children)
└── scripts/                            # Deploy and operations scripts
```

## Prerequisites

- AWS CLI configured with appropriate IAM permissions
- `jq` installed (`brew install jq`)
- `zip` installed (`brew install zip`)
- Node.js >= 22 installed locally (for gateway token generation)
- No Docker or Colima required — CodeBuild handles all container image builds in AWS

## Deployment

Three independent scripts, run in sequence:

| Script | Purpose | Time |
|--------|---------|------|
| `deploy-infra.sh <env>` | CFN infrastructure (VPC, ECS cluster, CodeBuild, ALB, etc.) | ~25 min |
| `deploy-mcp.sh <env> build-all` | Build MCP server images via CodeBuild, deploy ECS services | ~5 min |
| `deploy-openclaw.sh <env>` | Build gateway image via CodeBuild, deploy ECS service, create Cognito user | ~5 min |

### First-Time Full Deploy

```bash
# Step 1: Infrastructure (CFN)
VPC_CIDR=10.x.0.0/16 ./scripts/deploy-infra.sh <env>

# Step 2: MCP servers (CodeBuild builds + ECS deploy)
./scripts/deploy-mcp.sh <env> build-all

# Step 3: Gateway + Cognito
./scripts/deploy-openclaw.sh <env>

# Output:
# ╔══════════════════════════════════════════════════════════╗
# ║  Dashboard:  https://d1abc123.cloudfront.net             ║
# ║  Token:      a3f8...9d2b                                 ║
# ║  Username:   admin                                       ║
# ║  Password:   xK9m...pQ2w                                 ║
# ╚══════════════════════════════════════════════════════════╝
```

Each script is idempotent and safe to re-run individually.

### Delete Environment

```bash
# Empty S3 buckets first (CFN cannot delete non-empty buckets)
aws s3 rm s3://openclaw-<env>-codebuild-<account> --recursive
aws s3 rm s3://openclaw-<env>-backups-<account> --recursive

# Delete all stacks (parent + children in reverse order)
aws cloudformation delete-stack --stack-name openclaw-<env>
```

## Operations

| Script | Purpose |
|--------|---------|
| `ops-status.sh <env>` | Show ECS service status, task health, ALB targets, alarms |
| `ops-restart.sh <env> [--wait]` | Force new ECS deployment (rolling restart) |
| `ops-scale.sh <env> <count>` | Scale to 0 (stop) or N (start/scale out) |
| `ops-shell.sh <env>` | Interactive shell into running container (requires ECS Exec enabled) |
| `ops-logs.sh <env> [--follow] [--since <dur>]` | Tail CloudWatch Logs |
| `ops-rollback-image.sh <env> [tag]` | Roll back to a previous container image |

### Local Development

```bash
./scripts/start-local.sh              # Start locally
./scripts/start-local.sh --rebuild    # With full rebuild
```

Dashboard at http://localhost:18789. Token printed to terminal.

## Security

### Defense in Depth

This project implements 7 independent security layers.

```
Layer 1 — Network Perimeter
  WAF (IP allowlist + managed rules) → blocks unauthorized networks

Layer 2 — Authentication
  Cognito (user/password + optional MFA) → blocks unauthenticated users
  Lambda@Edge (session validation) → enforces auth on every request
  Gateway token (crypto-generated) → blocks unauthorized WebSocket connections

Layer 3 — Network Segmentation
  Air-gapped subnets (gateway, knowledge) → zero internet access
  Security groups (per-service) → strict service-to-service only
  DNS Firewall (AWS domains only) → blocks resolution of non-AWS domains

Layer 4 — IAM Data Perimeter
  Per-service least-privilege roles → each container can only call its own APIs
  aws:ResourceAccount condition → blocks cross-account API calls
  S3 endpoint policy → blocks access to external S3 buckets

Layer 5 — Container Hardening
  Non-root user (uid 1000/1001) → no privilege escalation
  All Linux capabilities dropped → no raw sockets or kernel exploits
  Read-only root filesystem → no writing malicious scripts to disk
  ECS Exec disabled → no interactive shell access

Layer 6 — Data Protection
  4 KMS CMKs with auto-rotation → encryption at rest
  EFS transit encryption → encryption in transit
  DenyHTTP on all S3 buckets → no unencrypted transfers
  Write protection (confirm: true) → destructive ops require explicit approval

Layer 7 — Audit & Detection
  CloudTrail (log file validation) → API activity trail
  VPC Flow Logs → network traffic audit
  CloudFront + ALB access logs → request-level audit
  CloudWatch alarms → automated alerting
```

### Network Isolation

The platform runs in a **VPC with 4 subnet tiers** and no NAT gateway. The gateway and knowledge services are fully air-gapped in private subnets. The ops and graphmem services run in public subnets with restricted outbound access for AWS API calls.

| Tier | Subnets | Services | Internet Access |
|------|---------|----------|-----------------|
| Public | 2 | ALB (ingress only), mcp-ops, mcp-graphmem | ALB: inbound from CF prefix list only. MCP: outbound 443 only, no inbound |
| Endpoint | 2 | 7 VPC endpoints (Bedrock, ECR, Logs, SSM, S3) | No |
| Compute | 2 | openclaw-gateway, mcp-knowledge | No — fully air-gapped, all traffic via VPC endpoints |
| Data | 2 | OpenSearch | No |

**Why two tiers for ECS services:** The gateway and knowledge server only need Bedrock, OpenSearch, and EFS — all reachable via VPC endpoints. They run in air-gapped Compute subnets with zero internet access. The ops and graphmem servers call 35+ AWS APIs that don't have VPC endpoints, so they run in Public subnets with outbound 443 only and no inbound access. A Route 53 DNS Firewall restricts their DNS resolution to AWS domains only.

**Security groups** enforce strict service-to-service communication — each service only accepts traffic from its upstream caller on its specific port. No service accepts traffic directly from the internet.

### Authentication

| Layer | Mechanism |
|-------|-----------|
| **Browser → CloudFront** | WAFv2 Web ACL (OWASP rules, IP reputation, rate limiting). Cognito User Pool with hosted UI. Admin-created users only (no self-signup). |
| **CloudFront → ALB** | Lambda@Edge validates Cognito session cookie on every request. |
| **ALB → Fargate** | ALB ingress restricted to CloudFront managed prefix list. No direct internet path. |
| **Browser → Gateway** | Gateway token (crypto-generated, stored in SSM SecureString). Required for WebSocket connections. |

### Gateway Security

The gateway runs AI inference and orchestrates MCP tool calls. Here's how it's locked down:

| Concern | Control |
|---------|---------|
| **Can it reach the internet?** | No. Air-gapped Compute subnet, no IGW/NAT route. Only VPC endpoints. |
| **Can it exfiltrate data?** | No. Outbound paths are VPC endpoints only (PrivateLink). No network path to external endpoints. |
| **Can it access arbitrary AWS services?** | No. IAM role scoped to Bedrock, EFS, SSM (`/openclaw/*`), and CloudWatch Logs only. |
| **Can it modify infrastructure?** | No. No EC2, ECS, Lambda, RDS, or IAM permissions. Infra ops are in mcp-ops, not the gateway. |
| **What if the container is compromised?** | Blast radius is limited: non-root user, no SSH, no internet, scoped IAM, all capabilities dropped, read-only filesystem on MCP containers, EFS access-point POSIX enforcement. |

### Recommendations for Production

| Priority | Recommendation | How |
|----------|----------------|-----|
| **Highly Recommended** | **Restrict WAF to your IP range** | WAF is already on CloudFront. Create an IP Set with your office/VPN CIDRs and add a WAF rule to allow only those IPs. This ensures only your team can access the application. |
| High | **Enforce MFA** | Set `MfaConfiguration: ON` in the Cognito User Pool (04-web.yaml) |
| High | **Federate authentication** | Integrate Cognito with corporate IdP (SAML/OIDC) for SSO |
| Medium | **Add custom domain + ACM cert** | Request ACM cert, add Route53 CNAME, configure CloudFront ViewerCertificate |
| Medium | **Enable GuardDuty + Security Hub** | The ops tools can READ findings but detection must be enabled separately |

## Example Prompts

Once deployed, try these prompts to explore what OpenClaw can do:

**Infrastructure:** "Show me the current state of all ECS services, any CloudWatch alarms in ALARM state, and recent error logs from the last hour."

**Cost:** "What's our AWS spend for the last 30 days broken down by service? Are there any unused resources we're paying for?"

**Security:** "Run a security check — show me any critical Security Hub findings, GuardDuty threats, and security groups with 0.0.0.0/0 on sensitive ports."

**Blast Radius:** "If the ALB failed, what would the blast radius be? Map all downstream dependencies."

**Change Forensics:** "Someone modified the production security group last night. Show me who changed it and a full timeline."

**Tagging:** "Run a tagging compliance check. Which resources are missing Environment, Owner, and CostCenter tags?"

**Infrastructure Graph:** "Crawl the account, then find any single points of failure and orphaned resources."

**Network:** "I can't reach the RDS instance from my ECS task. Check SG connectivity on port 5432 and show NACL rules."

**Knowledge + Compliance:** "Search our knowledge base for past incidents related to 'connection timeout'. Also run a compliance check for unencrypted resources."

**Well-Architected:** "List our Well-Architected workloads and show the risk summary. What are the top improvement recommendations for Reliability?"

## Contributing

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more information.

## License

This library is licensed under the MIT-0 License. See the [LICENSE](LICENSE) file.
