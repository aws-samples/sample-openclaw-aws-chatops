// mcp-graphmem/tools/graph-discovery.js — 5 discovery + compliance tools
// CommonJS (Lesson #9).
// Condition #5: wildcard_iam check REMOVED — no policy document access without iam:GetPolicyVersion.
"use strict";

const { z } = require("zod");

const CATEGORY = {
  name: "GraphMemDiscovery",
  description:
    "Discovery and compliance tools for AWS infrastructure graph. " +
    "Search resources, diff crawl snapshots, compliance checks, unused resources, and cost impact.",
};

const COST_ESTIMATES = {
  EcsService: (attrs) => {
    const count = attrs.desiredCount || 1;
    // Fargate ARM64: ~$0.03238/vCPU-hr + $0.00356/GB-hr, estimate 0.25vCPU 0.5GB
    return count * (0.25 * 0.03238 + 0.5 * 0.00356);
  },
  RdsInstance: () => 0.05,          // db.t3.small ~$0.034/hr, use conservative $0.05
  RdsCluster: () => 0.10,
  Alb: () => 0.008,
  LambdaFunction: () => 0.0,        // invocation-based
  ElastiCacheCluster: () => 0.034,  // cache.t3.small
  OpenSearchDomain: () => 0.10,
  EfsFilesystem: () => 0.0,         // usage-based
  NatGateway: () => 0.045,
};

function registerTools(server, deps) {
  const graphStore = deps.graphStore;
  const graph = graphStore.graph;

  // ── graph_search ──────────────────────────────────────────────────────────
  server.tool(
    "graph_search",
    {
      query: z.string().describe("Keyword or phrase to match against resource names, IDs, and descriptions"),
      resource_types: z
        .array(z.string())
        .optional()
        .describe("Filter by resource type labels (e.g. ['EcsService', 'SecurityGroup'])"),
      max_results: z.number().min(1).max(100).optional().default(20).describe("Maximum results to return"),
    },
    async ({ query, resource_types, max_results }) => {
      const results = [];
      const queryLower = query.toLowerCase();

      graph.forEachNode((nodeId, attrs) => {
        if (resource_types && resource_types.length > 0 && !resource_types.includes(attrs.label)) return;
        if (attrs.state === "stale") return;

        // Match against searchable fields
        const searchable = [
          nodeId,
          attrs.name,
          attrs.id,
          attrs.description,
          attrs.serviceName,
          attrs.dnsName,
          attrs.domainName,
        ].filter(Boolean).join(" ").toLowerCase();

        if (searchable.includes(queryLower)) {
          results.push({
            id: nodeId,
            label: attrs.label,
            name: attrs.name || attrs.id,
            criticality: attrs.criticality || 0,
            in_degree: graph.inDegree(nodeId),
            out_degree: graph.outDegree(nodeId),
            region: attrs.region,
            status: attrs.status || attrs.state || null,
          });
        }
      });

      // Sort by criticality descending
      results.sort((a, b) => b.criticality - a.criticality);
      const limited = results.slice(0, max_results);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              query,
              results: limited,
              total_matched: results.length,
              summary: `Found ${results.length} resources matching "${query}". Showing top ${limited.length}.`,
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_diff ────────────────────────────────────────────────────────────
  server.tool(
    "graph_diff",
    {
      resource_types: z
        .array(z.string())
        .optional()
        .describe("Filter diff to specific resource type labels"),
    },
    async ({ resource_types }) => {
      const prevResult = graphStore.loadPrev();
      if (!prevResult.loaded) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "No previous snapshot available. Run a second crawl to enable diff.",
                loaded: false,
              }, null, 2),
            },
          ],
        };
      }

      const prevGraph = prevResult.graph;
      const added = [];
      const removed = [];
      const modified = [];

      // Find added nodes (in current but not in prev)
      graph.forEachNode((nodeId, attrs) => {
        if (resource_types && resource_types.length > 0 && !resource_types.includes(attrs.label)) return;
        if (!prevGraph.hasNode(nodeId)) {
          added.push({ id: nodeId, label: attrs.label, name: attrs.name || attrs.id });
        }
      });

      // Find removed nodes (in prev but not in current)
      prevGraph.forEachNode((nodeId, attrs) => {
        if (resource_types && resource_types.length > 0 && !resource_types.includes(attrs.label)) return;
        if (!graph.hasNode(nodeId)) {
          removed.push({ id: nodeId, label: attrs.label, name: attrs.name || attrs.id });
        }
      });

      // Find modified nodes (compare key attributes)
      graph.forEachNode((nodeId, attrs) => {
        if (resource_types && resource_types.length > 0 && !resource_types.includes(attrs.label)) return;
        if (!prevGraph.hasNode(nodeId)) return;
        const prevAttrs = prevGraph.getNodeAttributes(nodeId);
        const changes = {};
        for (const key of ["state", "status", "runningCount", "desiredCount"]) {
          if (attrs[key] !== prevAttrs[key] && (attrs[key] !== undefined || prevAttrs[key] !== undefined)) {
            changes[key] = { from: prevAttrs[key], to: attrs[key] };
          }
        }
        if (Object.keys(changes).length > 0) {
          modified.push({ id: nodeId, label: attrs.label, name: attrs.name || attrs.id, changes });
        }
      });

      // Edge-level diff (count only)
      const edgesAdded = graph.size - prevGraph.size;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              added,
              removed,
              modified,
              edge_changes: { net: edgesAdded },
              prev_snapshot: {
                nodeCount: prevResult.nodeCount,
                edgeCount: prevResult.edgeCount,
              },
              current_snapshot: {
                nodeCount: graph.order,
                edgeCount: graph.size,
              },
              summary: `Since last crawl: +${added.length} added, -${removed.length} removed, ${modified.length} modified.`,
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_compliance_check ────────────────────────────────────────────────
  // Condition #5: wildcard_iam check REMOVED — requires iam:GetPolicyVersion which we don't have
  server.tool(
    "graph_compliance_check",
    {
      checks: z
        .array(z.enum(["public_sgs", "unencrypted", "single_az", "orphaned"]))
        .optional()
        .describe("Checks to run. Default: all. Available: public_sgs, unencrypted, single_az, orphaned"),
    },
    async ({ checks }) => {
      const checksToRun = checks && checks.length > 0
        ? checks
        : ["public_sgs", "unencrypted", "single_az", "orphaned"];

      const violations = [];
      const byCheck = {};

      // public_sgs: SGs with ingressCount > 0 on sensitive ports (rough check without rule vertices)
      if (checksToRun.includes("public_sgs")) {
        byCheck.public_sgs = [];
        graph.forEachNode((nodeId, attrs) => {
          if (attrs.label !== "SecurityGroup") return;
          if ((attrs.ingressCount || 0) === 0) return;

          // Check for SecurityGroupRule vertices with 0.0.0.0/0 on sensitive ports
          let foundViolation = false;
          graph.forEachOutNeighbor(nodeId, (ruleId, ruleAttrs) => {
            if (ruleAttrs.label === "SecurityGroupRule" &&
                ruleAttrs.cidrIpv4 === "0.0.0.0/0" &&
                [22, 3389, 3306, 5432].includes(ruleAttrs.fromPort)) {
              foundViolation = true;
            }
          });

          // If no rule vertices, check description for hints
          const desc = (attrs.description || "").toLowerCase();
          const hasHint = desc.includes("public") || desc.includes("open") || desc.includes("0.0.0.0");

          if (foundViolation || (hasHint && attrs.ingressCount > 0)) {
            const v = {
              id: nodeId,
              label: attrs.label,
              name: attrs.name || attrs.id,
              severity: "critical",
              check: "public_sgs",
              description: "Security group may allow public access on sensitive ports",
            };
            violations.push(v);
            byCheck.public_sgs.push(v);
          }
        });
      }

      // unencrypted: RDS/EFS/OpenSearch without ENCRYPTS_WITH edge to KMS
      if (checksToRun.includes("unencrypted")) {
        byCheck.unencrypted = [];
        const encryptableTypes = ["RdsInstance", "RdsCluster", "EfsFilesystem", "OpenSearchDomain"];
        graph.forEachNode((nodeId, attrs) => {
          if (!encryptableTypes.includes(attrs.label)) return;
          let hasEncryption = false;
          graph.forEachOutEdge(nodeId, (edge, edgeAttrs) => {
            if (edgeAttrs.type === "ENCRYPTS_WITH") hasEncryption = true;
          });
          if (!hasEncryption) {
            const v = {
              id: nodeId,
              label: attrs.label,
              name: attrs.name || attrs.id,
              severity: "high",
              check: "unencrypted",
              description: `${attrs.label} has no encryption-at-rest edge to a KMS key`,
            };
            violations.push(v);
            byCheck.unencrypted.push(v);
          }
        });
      }

      // single_az: ECS services with all IN_SUBNET edges pointing to same AZ
      if (checksToRun.includes("single_az")) {
        byCheck.single_az = [];
        graph.forEachNode((nodeId, attrs) => {
          if (attrs.label !== "EcsService") return;
          const azSet = new Set();
          graph.forEachOutNeighbor(nodeId, (nId, nAttrs) => {
            if (nAttrs.label === "Subnet" && nAttrs.az) azSet.add(nAttrs.az);
          });
          if (azSet.size === 1) {
            const v = {
              id: nodeId,
              label: attrs.label,
              name: attrs.name || attrs.id,
              severity: "high",
              check: "single_az",
              description: `ECS service only in AZ: ${Array.from(azSet).join(", ")}`,
            };
            violations.push(v);
            byCheck.single_az.push(v);
          }
        });
      }

      // orphaned: nodes with 0 in-edges AND 0 out-edges (excluding structural nodes)
      if (checksToRun.includes("orphaned")) {
        byCheck.orphaned = [];
        const structuralLabels = new Set(["Region", "AvailabilityZone"]);
        graph.forEachNode((nodeId, attrs) => {
          if (structuralLabels.has(attrs.label)) return;
          if (attrs.state === "stale") return;
          if (graph.inDegree(nodeId) === 0 && graph.outDegree(nodeId) === 0) {
            const v = {
              id: nodeId,
              label: attrs.label,
              name: attrs.name || attrs.id,
              severity: "medium",
              check: "orphaned",
              description: "Resource has no connections to any other resource",
            };
            violations.push(v);
            byCheck.orphaned.push(v);
          }
        });
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              violations,
              by_check: byCheck,
              total_count: violations.length,
              checks_run: checksToRun,
              summary: `Compliance check complete. ${violations.length} violations found across ${checksToRun.length} checks.`,
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_unused_resources ────────────────────────────────────────────────
  server.tool(
    "graph_unused_resources",
    {
      resource_types: z
        .array(z.string())
        .optional()
        .describe("Filter to specific resource type labels"),
      min_age_hours: z
        .number()
        .min(0)
        .optional()
        .default(24)
        .describe("Only include resources crawledAt older than this many hours"),
    },
    async ({ resource_types, min_age_hours }) => {
      const unused = [];
      const structuralLabels = new Set(["Region", "AvailabilityZone", "Vpc", "Subnet"]);
      const cutoff = new Date(Date.now() - min_age_hours * 3600 * 1000).toISOString();

      graph.forEachNode((nodeId, attrs) => {
        if (structuralLabels.has(attrs.label)) return; // expected to have 0 in-edges
        if (attrs.state === "stale") return;
        if (resource_types && resource_types.length > 0 && !resource_types.includes(attrs.label)) return;
        if (graph.inDegree(nodeId) !== 0) return;

        // Age filter
        if (attrs.crawledAt && attrs.crawledAt > cutoff) return;

        unused.push({
          id: nodeId,
          label: attrs.label,
          name: attrs.name || attrs.id,
          crawledAt: attrs.crawledAt || null,
          region: attrs.region,
          out_degree: graph.outDegree(nodeId),
        });
      });

      // Sort by type then name
      unused.sort((a, b) => {
        if (a.label !== b.label) return a.label.localeCompare(b.label);
        return (a.name || "").localeCompare(b.name || "");
      });

      const countByType = {};
      for (const r of unused) {
        countByType[r.label] = (countByType[r.label] || 0) + 1;
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              unused,
              count_by_type: countByType,
              total_count: unused.length,
              summary: `Found ${unused.length} potentially unused resources (0 in-edges, age >= ${min_age_hours}h).`,
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_cost_impact ─────────────────────────────────────────────────────
  server.tool(
    "graph_cost_impact",
    {
      resource_id: z.string().describe("ARN or partial ID of the resource"),
      max_depth: z.number().min(1).max(4).optional().default(3).describe("Blast radius depth"),
    },
    async ({ resource_id, max_depth }) => {
      const { bfsFromNode } = require("graphology-traversal");

      // Find root node
      let root = null;
      if (graph.hasNode(resource_id)) {
        root = resource_id;
      } else {
        graph.forEachNode((id) => {
          if (!root && id.includes(resource_id)) root = id;
        });
      }

      if (!root) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Resource not found: " + resource_id }) }],
        };
      }

      const impacted = [];
      const visited = new Set([root]);

      bfsFromNode(graph, root, (node, attrs, depth_) => {
        if (depth_ > max_depth) return true;
        if (node === root) return;
        if (visited.has(node)) return;
        visited.add(node);
        impacted.push({ id: node, ...attrs });
      }, { mode: "inbound" });

      // Estimate costs
      let totalHourly = 0;
      const costBreakdown = [];

      for (const node of impacted) {
        const estimateFn = COST_ESTIMATES[node.label];
        if (estimateFn) {
          const hourly = estimateFn(node);
          if (hourly > 0) {
            totalHourly += hourly;
            costBreakdown.push({
              id: node.id,
              label: node.label,
              name: node.name || node.id,
              hourly_cost: Math.round(hourly * 10000) / 10000,
              monthly_cost: Math.round(hourly * 720 * 100) / 100,
            });
          }
        }
      }

      const rootAttrs = graph.getNodeAttributes(root);
      const rootHourly = COST_ESTIMATES[rootAttrs.label]
        ? COST_ESTIMATES[rootAttrs.label](rootAttrs)
        : 0;
      totalHourly += rootHourly;

      costBreakdown.sort((a, b) => b.hourly_cost - a.hourly_cost);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              resource: root,
              resource_label: rootAttrs.label,
              impacted_resources: impacted.map((n) => ({ id: n.id, label: n.label, name: n.name || n.id })),
              cost_breakdown: costBreakdown,
              hourly_cost_at_risk: Math.round(totalHourly * 10000) / 10000,
              monthly_cost_at_risk: Math.round(totalHourly * 720 * 100) / 100,
              summary: `If ${rootAttrs.label || root} fails, estimated $${(totalHourly * 720).toFixed(2)}/month at risk ` +
                `across ${impacted.length} impacted resources.`,
            }, null, 2),
          },
        ],
      };
    }
  );
}

module.exports = { CATEGORY, registerTools };
