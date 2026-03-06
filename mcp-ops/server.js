// mcp-ops/server.js — AWS Operations MCP server (HTTP transport)
// CommonJS (Lesson #9), per-request McpServer (Lesson #31)
// Streamable HTTP on configurable port (default 8002) via PORT env var
"use strict";

const express = require("express");
const { EC2Client } = require("@aws-sdk/client-ec2");
const { CloudWatchClient } = require("@aws-sdk/client-cloudwatch");
const { CostExplorerClient } = require("@aws-sdk/client-cost-explorer");
const { CloudFormationClient } = require("@aws-sdk/client-cloudformation");
const { ECSClient } = require("@aws-sdk/client-ecs");
const { CloudWatchLogsClient } = require("@aws-sdk/client-cloudwatch-logs");
const { OpenSearchClient } = require("@aws-sdk/client-opensearch");
const { SNSClient } = require("@aws-sdk/client-sns");
const { LambdaClient } = require("@aws-sdk/client-lambda");
const { ElasticLoadBalancingV2Client } = require("@aws-sdk/client-elastic-load-balancing-v2");
const { AutoScalingClient } = require("@aws-sdk/client-auto-scaling");
const { SQSClient } = require("@aws-sdk/client-sqs");
const { S3Client } = require("@aws-sdk/client-s3");
const { RDSClient } = require("@aws-sdk/client-rds");
const { EKSClient } = require("@aws-sdk/client-eks");
const { SSMClient } = require("@aws-sdk/client-ssm");
const { WellArchitectedClient } = require("@aws-sdk/client-wellarchitected");
const { SecurityHubClient } = require("@aws-sdk/client-securityhub");
const { AccessAnalyzerClient } = require("@aws-sdk/client-accessanalyzer");
const { GuardDutyClient } = require("@aws-sdk/client-guardduty");
const { ComputeOptimizerClient } = require("@aws-sdk/client-compute-optimizer");
const { ResourceGroupsTaggingAPIClient } = require("@aws-sdk/client-resource-groups-tagging-api");
const { CloudTrailClient } = require("@aws-sdk/client-cloudtrail");
const { BackupClient } = require("@aws-sdk/client-backup");
const { EFSClient } = require("@aws-sdk/client-efs");

const AWS_REGION = process.env.AWS_REGION || "us-east-1";

// ─── AWS SDK Clients (shared across tool modules) ────────────────────────────

const clients = {
  ec2: new EC2Client({ region: AWS_REGION }),
  cloudwatch: new CloudWatchClient({ region: AWS_REGION }),
  costexplorer: new CostExplorerClient({ region: "us-east-1" }), // Cost Explorer is us-east-1 only
  cloudformation: new CloudFormationClient({ region: AWS_REGION }),
  ecs: new ECSClient({ region: AWS_REGION }),
  cloudwatchlogs: new CloudWatchLogsClient({ region: AWS_REGION }),
  opensearch: new OpenSearchClient({ region: AWS_REGION }),
  sns: new SNSClient({ region: AWS_REGION }),
  lambda: new LambdaClient({ region: AWS_REGION }),
  elbv2: new ElasticLoadBalancingV2Client({ region: AWS_REGION }),
  autoscaling: new AutoScalingClient({ region: AWS_REGION }),
  sqs: new SQSClient({ region: AWS_REGION }),
  s3: new S3Client({ region: AWS_REGION }),
  rds: new RDSClient({ region: AWS_REGION }),
  eks: new EKSClient({ region: AWS_REGION }),
  ssm: new SSMClient({ region: AWS_REGION }),
  wa: new WellArchitectedClient({ region: AWS_REGION }),
  securityhub: new SecurityHubClient({ region: AWS_REGION }),
  accessanalyzer: new AccessAnalyzerClient({ region: AWS_REGION }),
  guardduty: new GuardDutyClient({ region: AWS_REGION }),
  computeoptimizer: new ComputeOptimizerClient({ region: AWS_REGION }),
  tagging: new ResourceGroupsTaggingAPIClient({ region: AWS_REGION }),
  cloudtrail: new CloudTrailClient({ region: AWS_REGION }),
  backup: new BackupClient({ region: AWS_REGION }),
  efs: new EFSClient({ region: AWS_REGION }),
};

// ─── Tool Modules ────────────────────────────────────────────────────────────

const modules = [
  require("./tools/compute"),
  require("./tools/monitoring"),
  require("./tools/cost"),
  require("./tools/security"),
  require("./tools/storage"),
  require("./tools/ssm"),
  require("./tools/well-architected"),
  require("./tools/tagging"),
  require("./tools/cfn"),
  require("./tools/network"),
  require("./tools/audit"),
  require("./tools/backup"),
];

// Build capabilities summary from each module's CATEGORY metadata
const capabilities = modules
  .filter((m) => m.CATEGORY)
  .map((m) => ({ name: m.CATEGORY.name, description: m.CATEGORY.description }));

const SERVER_DESCRIPTION =
  "AWS Operations MCP server providing " +
  capabilities.length +
  " tool categories: " +
  capabilities.map((c) => c.name).join(", ") +
  ". " +
  capabilities.map((c) => c.name + " -- " + c.description).join(" ");

function registerAllTools(server) {
  for (const mod of modules) {
    mod.registerTools(server, clients);
  }
}

// ─── HTTP Server ─────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.get("/health", (req, res) =>
  res.json({ status: "ok", service: "ops-mcp" })
);

app.get("/capabilities", (req, res) =>
  res.json({ categories: capabilities })
);

async function initMcp() {
  try {
    const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
    const {
      StreamableHTTPServerTransport,
    } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");

    const serverInfo = { name: "ops", version: "1.0.0" };
    const serverOpts = { instructions: SERVER_DESCRIPTION };

    if (
      typeof StreamableHTTPServerTransport.createExpressHandler === "function"
    ) {
      const mcpServer = new McpServer(serverInfo, serverOpts);
      registerAllTools(mcpServer);
      app.use(
        "/mcp",
        StreamableHTTPServerTransport.createExpressHandler(mcpServer)
      );
      console.log(
        "[mcp] Using StreamableHTTPServerTransport.createExpressHandler"
      );
    } else {
      // Per-request McpServer instances (Lesson #31)
      app.post("/mcp", async (req, res) => {
        try {
          const server = new McpServer(serverInfo, serverOpts);
          registerAllTools(server);
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
        } catch (err) {
          console.error("[mcp] Request error:", err.message);
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: "2.0",
              error: { code: -32603, message: err.message },
              id: req.body?.id || null,
            });
          }
        }
      });
      console.log("[mcp] Using per-request McpServer (Lesson #31 fix)");
    }

    console.log("[mcp] Ops MCP server initialized");
  } catch (err) {
    console.error("[mcp] Failed to initialize MCP transport:", err.message);
    process.exit(1);
  }
}

const PORT = parseInt(process.env.PORT || "8002", 10);

initMcp().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Ops MCP server running on http://0.0.0.0:${PORT}/mcp`);
    console.log(`Health check: http://0.0.0.0:${PORT}/health`);
    console.log("Region: " + AWS_REGION);
    console.log("Capabilities:");
    for (const cap of capabilities) {
      console.log(`  ${cap.name}: ${cap.description}`);
    }
  });
});
