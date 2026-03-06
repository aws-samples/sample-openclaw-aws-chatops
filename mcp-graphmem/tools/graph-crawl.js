// mcp-graphmem/tools/graph-crawl.js — 3 MCP tools: graph_crawl_account, graph_crawl_status, graph_stats
// CommonJS (Lesson #9). Pattern matches mcp-ops/tools/compute.js exactly.
"use strict";

const { z } = require("zod");
const crypto = require("crypto");

const CATEGORY = {
  name: "GraphMem",
  description:
    "In-memory graph of AWS infrastructure. Crawl account resources, " +
    "track crawl progress, and query graph statistics for impact analysis.",
};

const GRAPH_MODEL = {
  description: "Directed graph. Edges point from dependent → dependency (e.g., CloudFront → ALB → EcsService). Resources at the bottom (Subnets, KMS, IAM) are depended upon; resources at the top (CloudFront, Route53) are consumers.",
  edges: {
    CONTAINS: "parent → child (Vpc→Subnet, EcsCluster→EcsService, Alb→Listener, Route53HostedZone→Record)",
    IN_SUBNET: "resource → Subnet (EcsService, Lambda, RDS, EFS, OpenSearch, ElastiCache)",
    HAS_SG: "resource → SecurityGroup (ENI, EcsService, Lambda, RDS, OpenSearch, ElastiCache)",
    ASSOCIATED_WITH: "resource → related (RouteTable→Subnet, NatGateway→Subnet, IGW→Vpc, VpcEndpoint→Vpc)",
    TARGETS: "Alb → TargetGroup",
    REGISTERED_WITH: "EcsService → TargetGroup",
    ORIGIN_IS: "CloudFront → origin (Alb or S3Bucket)",
    RESOLVES_TO: "Route53Record → target (CloudFront or Alb)",
    USES_ROLE: "EcsService/Lambda → IamRole",
    USES_POLICY: "IamRole → IamPolicy",
    MOUNTS: "EcsService → EfsFilesystem",
    ENCRYPTS_WITH: "RDS/EFS → KmsKey",
  },
  traversal_guide: {
    graph_blast_radius: "Follows INBOUND edges from the target. Start from infrastructure resources (ALB, Subnet, SG, KMS) — not consumers (CloudFront, Route53). Example: blast radius of an ALB finds EcsServices, TargetGroups, CloudFront that depend on it.",
    "graph_dependency_map upstream": "Follows OUTBOUND edges. Shows what a resource depends on. Example: EcsService upstream → Subnet, SecurityGroup, IamRole, EFS, TargetGroup.",
    "graph_dependency_map downstream": "Follows INBOUND edges. Shows what depends on a resource. Same direction as blast_radius but returns the dependency tree, not impact severity.",
    graph_network_path: "Bidirectional shortest path (ignores edge direction). Use for reachability between any two resources.",
    graph_impact_analysis: "Like blast_radius but also detects SPOFs — resources with only one path and no redundancy.",
  },
};

function registerTools(server, deps) {
  const graphStore = deps.graphStore;
  const crawler = deps.crawler;
  const graph = graphStore.graph;

  // ── graph_crawl_account ────────────────────────────────────────────────────
  server.tool(
    "graph_crawl_account",
    {
      scope: z
        .enum(["full", "vpc", "compute", "network", "storage", "identity"])
        .optional()
        .default("full")
        .describe(
          "Crawl scope: full (all phases 1-4), vpc (VPCs+Subnets only), " +
          "compute (ECS+Lambda+ALB), network (SGs+ENIs+Routes), " +
          "storage (Phase 2: RDS/S3/DynamoDB/EFS/SQS/SNS/ElastiCache), " +
          "identity (Phase 3: IAM/KMS/Secrets/SSM/CloudFront/Route53/ACM)"
        ),
      dry_run: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, report what would be crawled without modifying the graph"),
      force: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, force new crawl even if one is already running"),
    },
    async ({ scope, dry_run, force }) => {
      // Check if a crawl is already running
      const latest = crawler.getLatestCrawlStatus();
      if (latest && latest.status === "running" && !force) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                message: "A crawl is already running. Use force=true to start a new one.",
                current_crawl: latest,
              }, null, 2),
            },
          ],
        };
      }

      const crawlId = crypto.randomUUID();

      if (dry_run) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                crawl_id: crawlId,
                status: "dry_run",
                scope,
                would_crawl: [
                  "1A: VPCs, Subnets, Internet Gateways, NAT Gateways, Route Tables, Security Groups, VPC Endpoints",
                  "1B: Network Interfaces (ENIs) with SG associations",
                  "1C: ECS Clusters/Services, Lambda Functions, ALBs, Target Groups, Listeners",
                  "2 (if full/storage): RDS, S3, OpenSearch, EFS, SQS, SNS, DynamoDB, ElastiCache, EventBridge",
                  "3 (if full/identity): IAM Roles/Policies, KMS, Secrets Manager, SSM, CloudFront, Route53, ACM",
                  "4 (if full): Edge resolution — ECS→IAM, Lambda→IAM, RDS/EFS→KMS, ECS→EFS mounts",
                ],
              }, null, 2),
            },
          ],
        };
      }

      // Fire and forget — do not await
      crawler.runCrawl(crawlId, scope).catch((err) => {
        console.error("[graph_crawl_account] Background crawl error:", err.message);
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              crawl_id: crawlId,
              status: "started",
              scope,
              message: "Crawl started in background. Use graph_crawl_status to check progress.",
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_crawl_status ─────────────────────────────────────────────────────
  server.tool(
    "graph_crawl_status",
    {
      crawl_id: z
        .string()
        .optional()
        .describe("Crawl ID returned by graph_crawl_account. Omit to get latest crawl status."),
    },
    async ({ crawl_id }) => {
      const status = crawl_id
        ? crawler.getCrawlStatus(crawl_id)
        : crawler.getLatestCrawlStatus();

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(status, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_stats ────────────────────────────────────────────────────────────
  server.tool(
    "graph_stats",
    {},
    async () => {
      const stats = graphStore.getStats();

      // Count nodes by label
      const nodesByType = {};
      graph.forEachNode((nodeId, attrs) => {
        const label = attrs.label || "Unknown";
        nodesByType[label] = (nodesByType[label] || 0) + 1;
      });

      // Count edges by type
      const edgesByType = {};
      graph.forEachEdge((edgeKey, attrs) => {
        const type = attrs.type || "UNKNOWN";
        edgesByType[type] = (edgesByType[type] || 0) + 1;
      });

      // Build summary string
      let summary = `Graph contains ${stats.nodeCount} nodes and ${stats.edgeCount} edges`;
      if (stats.lastCrawledAt) {
        const crawledAgo = Math.round((Date.now() - new Date(stats.lastCrawledAt).getTime()) / 1000);
        summary += `. Last crawled ${crawledAgo} seconds ago`;
      } else {
        summary += ". No crawl has been run yet";
      }

      const result = {
        node_count: stats.nodeCount,
        edge_count: stats.edgeCount,
        last_crawled_at: stats.lastCrawledAt,
        graph_file_size_bytes: stats.graphFileSizeBytes,
        nodes_by_type: nodesByType,
        edges_by_type: edgesByType,
        graph_model: GRAPH_MODEL,
        summary,
      };

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );
}

module.exports = { CATEGORY, registerTools };
