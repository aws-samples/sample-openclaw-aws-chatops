// mcp-graphmem/server.js — AWS infrastructure graph MCP server (HTTP transport)
// CommonJS (Lesson #9), per-request McpServer (Lesson #31)
// Streamable HTTP on configurable port (default 8003) via PORT env var
"use strict";

const express = require("express");
const { EC2Client } = require("@aws-sdk/client-ec2");
const { ECSClient } = require("@aws-sdk/client-ecs");
const { LambdaClient } = require("@aws-sdk/client-lambda");
const { ElasticLoadBalancingV2Client } = require("@aws-sdk/client-elastic-load-balancing-v2");
const { RDSClient } = require("@aws-sdk/client-rds");
const { S3Client } = require("@aws-sdk/client-s3");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { OpenSearchClient } = require("@aws-sdk/client-opensearch");
const { ElastiCacheClient } = require("@aws-sdk/client-elasticache");
const { EFSClient } = require("@aws-sdk/client-efs");
const { SQSClient } = require("@aws-sdk/client-sqs");
const { SNSClient } = require("@aws-sdk/client-sns");
const { IAMClient } = require("@aws-sdk/client-iam");
const { KMSClient } = require("@aws-sdk/client-kms");
const { SecretsManagerClient } = require("@aws-sdk/client-secrets-manager");
const { SSMClient } = require("@aws-sdk/client-ssm");
const { CloudFrontClient } = require("@aws-sdk/client-cloudfront");
const { Route53Client } = require("@aws-sdk/client-route-53");
const { ACMClient } = require("@aws-sdk/client-acm");
const { EventBridgeClient } = require("@aws-sdk/client-eventbridge");

const AWS_REGION = process.env.AWS_REGION || "us-east-1";

// ─── AWS SDK Clients ──────────────────────────────────────────────────────────

const clients = {
  ec2: new EC2Client({ region: AWS_REGION }),
  ecs: new ECSClient({ region: AWS_REGION }),
  lambda: new LambdaClient({ region: AWS_REGION }),
  elbv2: new ElasticLoadBalancingV2Client({ region: AWS_REGION }),
  rds: new RDSClient({ region: AWS_REGION }),
  s3: new S3Client({ region: AWS_REGION }),
  dynamodb: new DynamoDBClient({ region: AWS_REGION }),
  opensearch: new OpenSearchClient({ region: AWS_REGION }),
  elasticache: new ElastiCacheClient({ region: AWS_REGION }),
  efs: new EFSClient({ region: AWS_REGION }),
  sqs: new SQSClient({ region: AWS_REGION }),
  sns: new SNSClient({ region: AWS_REGION }),
  iam: new IAMClient({ region: AWS_REGION }),
  kms: new KMSClient({ region: AWS_REGION }),
  secrets: new SecretsManagerClient({ region: AWS_REGION }),
  ssm: new SSMClient({ region: AWS_REGION }),
  cloudfront: new CloudFrontClient({ region: "us-east-1" }), // CloudFront is always us-east-1
  route53: new Route53Client({ region: "us-east-1" }),       // Route53 is always us-east-1
  acm: new ACMClient({ region: AWS_REGION }),
  eventbridge: new EventBridgeClient({ region: AWS_REGION }),
};

// ─── Graph store and crawler ──────────────────────────────────────────────────

const graphStore = require("./lib/graph-store");
const crawler = require("./crawler");

// Initialize crawler with AWS clients
crawler.init(clients);

// ─── Tool Modules ─────────────────────────────────────────────────────────────

const modules = [
  require("./tools/graph-crawl"),
  require("./tools/graph-analysis"),
  require("./tools/graph-discovery"),
];

const capabilities = modules
  .filter((m) => m.CATEGORY)
  .map((m) => ({ name: m.CATEGORY.name, description: m.CATEGORY.description }));

const SERVER_DESCRIPTION =
  "AWS infrastructure graph MCP server. 13 tools: " +
  "graph_crawl_account, graph_crawl_status, graph_stats (crawl management); " +
  "graph_dependency_map, graph_blast_radius, graph_impact_analysis, " +
  "graph_single_points_of_failure, graph_network_path (impact analysis); " +
  "graph_search, graph_diff, graph_compliance_check, " +
  "graph_unused_resources, graph_cost_impact (discovery and compliance).";

function registerAllTools(server) {
  for (const mod of modules) {
    mod.registerTools(server, { graphStore, crawler });
  }
}

// ─── HTTP Server ──────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.get("/health", (req, res) => {
  const stats = graphStore.getStats();
  res.json({
    status: "ok",
    service: "graphmem-mcp",
    graphLoaded: stats.nodeCount > 0,
    nodeCount: stats.nodeCount,
  });
});

app.get("/capabilities", (req, res) =>
  res.json({ categories: capabilities })
);

async function initMcp() {
  try {
    const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
    const {
      StreamableHTTPServerTransport,
    } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");

    const serverInfo = { name: "graphmem", version: "2.0.0" };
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

    console.log("[mcp] GraphMem MCP server initialized — 13 tools across 3 modules");
  } catch (err) {
    console.error("[mcp] Failed to initialize MCP transport:", err.message);
    process.exit(1);
  }
}

const PORT = parseInt(process.env.PORT || "8003", 10);

// Load graph from EFS on startup (best-effort)
const loadResult = graphStore.load();
console.log("[startup] Graph loaded: " + loadResult.nodeCount + " nodes, " + (loadResult.edgeCount || 0) + " edges");

initMcp().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log("[startup] GraphMem MCP server ready on port " + PORT);
    console.log("Health check: http://0.0.0.0:" + PORT + "/health");
    console.log("Region: " + AWS_REGION);
    console.log("Tools: 13 (graph-crawl: 3, graph-analysis: 5, graph-discovery: 5)");
  });
});
