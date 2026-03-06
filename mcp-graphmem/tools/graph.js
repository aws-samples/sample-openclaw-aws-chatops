// mcp-graphmem/tools/graph.js — 3 MCP tools: graph_crawl_account, graph_crawl_status, graph_stats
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

function registerTools(server, deps) {
  const graphStore = deps.graphStore;
  const crawler = deps.crawler;
  const graph = graphStore.graph;

  // ── graph_crawl_account ────────────────────────────────────────────────────
  server.tool(
    "graph_crawl_account",
    {
      scope: z
        .enum(["full", "vpc", "compute", "network"])
        .optional()
        .default("full")
        .describe(
          "Crawl scope: full (all Phase 1 resources), vpc (VPCs+Subnets only), " +
          "compute (ECS+Lambda+ALB), network (SGs+ENIs+Routes)"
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
