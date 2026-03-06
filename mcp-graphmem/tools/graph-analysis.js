// mcp-graphmem/tools/graph-analysis.js — 5 impact analysis tools
// CommonJS (Lesson #9). Uses graphology-traversal bfsFromNode + graphology-shortest-path.
"use strict";

const { z } = require("zod");
const { bfsFromNode } = require("graphology-traversal");
const { bidirectional } = require("graphology-shortest-path/unweighted");

const CATEGORY = {
  name: "GraphMemAnalysis",
  description:
    "Impact analysis tools for AWS infrastructure graph. " +
    "Dependency mapping, blast radius, SPOF detection, and network path tracing.",
};

// Find a node by exact ARN or partial match (last segment / substring)
function findNode(graph, resourceId) {
  if (graph.hasNode(resourceId)) return resourceId;
  let found = null;
  graph.forEachNode((id) => {
    if (!found && id.includes(resourceId)) found = id;
  });
  return found;
}

function registerTools(server, deps) {
  const graphStore = deps.graphStore;
  const graph = graphStore.graph;

  // ── graph_dependency_map ───────────────────────────────────────────────────
  server.tool(
    "graph_dependency_map",
    {
      resource_id: z.string().describe("ARN or partial ID of the resource"),
      direction: z
        .enum(["upstream", "downstream", "both"])
        .optional()
        .default("both")
        .describe("upstream = what this depends on, downstream = what depends on this"),
      depth: z.number().min(1).max(5).optional().default(3).describe("Traversal depth (1-5)"),
      include_stale: z.boolean().optional().default(false).describe("Include stale nodes"),
    },
    async ({ resource_id, direction, depth, include_stale }) => {
      const root = findNode(graph, resource_id);
      if (!root) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Resource not found: " + resource_id }) }],
        };
      }

      const nodes = [];
      const edges = [];
      const visited = new Set([root]);

      function traverse(startNode, followInEdges) {
        let currentDepth = 0;
        bfsFromNode(graph, startNode, (node, attrs, depth_) => {
          if (depth_ > depth) return true; // stop
          if (node === startNode) return;
          if (!include_stale && attrs.state === "stale") return;
          if (visited.has(node)) return;
          visited.add(node);
          nodes.push({ id: node, ...attrs });
          // Collect edges connecting this node to already-visited nodes.
          // BFS outbound discovers node via root→node (an in-edge of node).
          // BFS inbound discovers node via node→root (an out-edge of node).
          if (followInEdges) {
            graph.forEachOutEdge(node, (edge, edgeAttrs, _, target) => {
              if (visited.has(target) || target === startNode) {
                edges.push({ source: node, target, type: edgeAttrs.type });
              }
            });
          } else {
            graph.forEachInEdge(node, (edge, edgeAttrs, source) => {
              if (visited.has(source) || source === startNode) {
                edges.push({ source, target: node, type: edgeAttrs.type });
              }
            });
          }
        }, { mode: followInEdges ? "inbound" : "outbound" });
      }

      const rootAttrs = graph.getNodeAttributes(root);
      if (direction === "upstream" || direction === "both") {
        traverse(root, false); // follow out-edges = what this depends on
      }
      if (direction === "downstream" || direction === "both") {
        traverse(root, true); // follow in-edges = what depends on this
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              root,
              root_attrs: rootAttrs,
              direction,
              depth,
              nodes,
              edges,
              summary: `Found ${nodes.length} related nodes at depth ${depth} (${direction}) from ${rootAttrs.label || root}`,
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_blast_radius ────────────────────────────────────────────────────
  server.tool(
    "graph_blast_radius",
    {
      resource_id: z.string().describe("ARN or partial ID of the resource to fail"),
      max_depth: z.number().min(1).max(6).optional().default(4).describe("Max traversal depth"),
      severity_filter: z
        .enum(["all", "critical", "high"])
        .optional()
        .default("all")
        .describe("Filter results by severity"),
    },
    async ({ resource_id, max_depth, severity_filter }) => {
      const root = findNode(graph, resource_id);
      if (!root) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Resource not found: " + resource_id }) }],
        };
      }

      const impacted = [];
      const edges = [];
      const visited = new Set([root]);

      // BFS following IN-edges (who depends on this resource)
      bfsFromNode(graph, root, (node, attrs, depth_) => {
        if (depth_ > max_depth) return true;
        if (node === root) return;
        if (visited.has(node)) return;
        visited.add(node);

        const criticality = attrs.criticality || 0;
        let severity = "low";
        if (criticality >= 85) severity = "critical";
        else if (criticality >= 60) severity = "high";
        else if (criticality >= 35) severity = "medium";

        if (severity_filter === "critical" && severity !== "critical") return;
        if (severity_filter === "high" && severity !== "critical" && severity !== "high") return;

        impacted.push({ id: node, severity, criticality, ...attrs });
        graph.forEachInEdge(node, (edge, edgeAttrs, source) => {
          if (visited.has(source)) {
            edges.push({ source, target: node, type: edgeAttrs.type });
          }
        });
      }, { mode: "inbound" });

      // Sort by criticality descending
      impacted.sort((a, b) => (b.criticality || 0) - (a.criticality || 0));

      const countsBySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
      for (const n of impacted) {
        countsBySeverity[n.severity] = (countsBySeverity[n.severity] || 0) + 1;
      }

      const rootAttrs = graph.getNodeAttributes(root);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              resource: root,
              resource_label: rootAttrs.label,
              nodes: impacted,
              edges,
              counts_by_severity: countsBySeverity,
              summary: `If ${rootAttrs.label || root} fails, ${impacted.length} resources are impacted. ` +
                `Critical: ${countsBySeverity.critical}, High: ${countsBySeverity.high}, ` +
                `Medium: ${countsBySeverity.medium}, Low: ${countsBySeverity.low}.`,
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_impact_analysis ─────────────────────────────────────────────────
  server.tool(
    "graph_impact_analysis",
    {
      resource_id: z.string().describe("ARN or partial ID of the resource"),
      action: z
        .enum(["remove", "modify", "fail"])
        .optional()
        .default("fail")
        .describe("Action being simulated"),
      modification_detail: z.string().optional().describe("Description of the modification"),
      include_mitigations: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include suggested mitigations for each SPOF"),
    },
    async ({ resource_id, action, modification_detail, include_mitigations }) => {
      const root = findNode(graph, resource_id);
      if (!root) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Resource not found: " + resource_id }) }],
        };
      }

      const rootAttrs = graph.getNodeAttributes(root);
      const impacted = [];
      const spofs = [];
      const mitigations = [];
      const visited = new Set([root]);

      bfsFromNode(graph, root, (node, attrs, depth_) => {
        if (depth_ > 5) return true;
        if (node === root) return;
        if (visited.has(node)) return;
        visited.add(node);

        // Detect critical path: node has only one in-edge path back to this resource
        const inNeighbors = [];
        graph.forEachInNeighbor(node, (n) => inNeighbors.push(n));
        const criticalPath = inNeighbors.length <= 1;

        // Detect no redundancy: no sibling of same type in same subnet/AZ
        let noRedundancy = false;
        if (attrs.label) {
          let siblingCount = 0;
          graph.forEachNode((nId, nAttrs) => {
            if (nId !== node && nAttrs.label === attrs.label &&
                (nAttrs.az === attrs.az || nAttrs.region === attrs.region)) {
              siblingCount++;
            }
          });
          noRedundancy = siblingCount === 0;
        }

        const isSPOF = criticalPath && noRedundancy;
        if (isSPOF) {
          spofs.push({ id: node, label: attrs.label, name: attrs.name || attrs.id });
          if (include_mitigations) {
            mitigations.push({
              resource: node,
              label: attrs.label,
              suggestion: generateMitigation(attrs.label),
            });
          }
        }

        impacted.push({ id: node, critical_path: criticalPath, no_redundancy: noRedundancy, is_spof: isSPOF, ...attrs });
      }, { mode: "inbound" });

      const severityDist = { critical: 0, high: 0, medium: 0, low: 0 };
      for (const n of impacted) {
        const c = n.criticality || 0;
        if (c >= 85) severityDist.critical++;
        else if (c >= 60) severityDist.high++;
        else if (c >= 35) severityDist.medium++;
        else severityDist.low++;
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              resource: root,
              resource_label: rootAttrs.label,
              action,
              modification_detail: modification_detail || null,
              impacted_nodes: impacted,
              spofs,
              mitigations: include_mitigations ? mitigations : [],
              action_summary: `Simulating ${action} of ${rootAttrs.label || root} impacts ${impacted.length} resources. ` +
                `${spofs.length} single points of failure detected.`,
              severity_distribution: severityDist,
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_single_points_of_failure ────────────────────────────────────────
  server.tool(
    "graph_single_points_of_failure",
    {
      scope: z.string().optional().describe("Filter by VPC ID or resource type"),
      min_criticality_score: z
        .number()
        .min(0)
        .max(100)
        .optional()
        .default(60)
        .describe("Minimum criticality score to include"),
      include_remediation: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include remediation suggestions"),
    },
    async ({ scope, min_criticality_score, include_remediation }) => {
      const spofs = [];

      graph.forEachNode((nodeId, attrs) => {
        const criticality = attrs.criticality || 0;
        if (criticality < min_criticality_score) return;
        if (attrs.state === "stale") return;

        // Filter by scope if provided
        if (scope) {
          if (!nodeId.includes(scope) && !(attrs.label && attrs.label.toLowerCase().includes(scope.toLowerCase()))) {
            return;
          }
        }

        const inDeg = graph.inDegree(nodeId);
        const outDeg = graph.outDegree(nodeId);

        // SPOF indicators:
        // 1. High in-degree + no sibling of same type in same AZ
        let siblingCount = 0;
        graph.forEachNode((nId, nAttrs) => {
          if (nId !== nodeId && nAttrs.label === attrs.label &&
              nAttrs.az === attrs.az && attrs.az) {
            siblingCount++;
          }
        });
        const highInDegNoSibling = inDeg >= 3 && siblingCount === 0;

        // 2. Single AZ (ECS service / RDS with all subnets in same AZ)
        let singleAz = false;
        if (attrs.label === "EcsService" || attrs.label === "RdsInstance") {
          const azSet = new Set();
          graph.forEachOutNeighbor(nodeId, (nId, nAttrs) => {
            if (nAttrs.label === "Subnet" && nAttrs.az) azSet.add(nAttrs.az);
          });
          singleAz = azSet.size === 1;
        }

        if (highInDegNoSibling || singleAz) {
          const spofScore = Math.round((inDeg * 20 + criticality) / 2);
          let severity = "medium";
          if (spofScore >= 80) severity = "critical";
          else if (spofScore >= 50) severity = "high";

          spofs.push({
            id: nodeId,
            label: attrs.label,
            name: attrs.name || attrs.id,
            criticality,
            spof_score: spofScore,
            severity,
            in_degree: inDeg,
            reasons: [
              ...(highInDegNoSibling ? ["High dependency count (" + inDeg + ") with no sibling in same AZ"] : []),
              ...(singleAz ? ["Single AZ deployment"] : []),
            ],
            remediation: include_remediation ? generateMitigation(attrs.label) : undefined,
          });
        }
      });

      spofs.sort((a, b) => b.spof_score - a.spof_score);

      const bySeverity = { critical: 0, high: 0, medium: 0 };
      for (const s of spofs) bySeverity[s.severity] = (bySeverity[s.severity] || 0) + 1;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              spofs,
              total_count: spofs.length,
              by_severity: bySeverity,
              summary: `Found ${spofs.length} single points of failure with criticality >= ${min_criticality_score}. ` +
                `Critical: ${bySeverity.critical}, High: ${bySeverity.high}, Medium: ${bySeverity.medium}.`,
            }, null, 2),
          },
        ],
      };
    }
  );

  // ── graph_network_path ────────────────────────────────────────────────────
  server.tool(
    "graph_network_path",
    {
      source_id: z.string().describe("ARN or partial ID of the source resource"),
      target_id: z.string().describe("ARN or partial ID of the target resource"),
      include_sg_rules: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include SG rule details for each SG on the path"),
    },
    async ({ source_id, target_id, include_sg_rules }) => {
      const source = findNode(graph, source_id);
      const target = findNode(graph, target_id);

      if (!source) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Source not found: " + source_id }) }],
        };
      }
      if (!target) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Target not found: " + target_id }) }],
        };
      }

      let pathNodes = null;
      try {
        pathNodes = bidirectional(graph, source, target);
      } catch (err) {
        // No path found
        pathNodes = null;
      }

      if (!pathNodes || pathNodes.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                source,
                target,
                path: null,
                reachable: false,
                summary: `No path found between ${source_id} and ${target_id}`,
              }, null, 2),
            },
          ],
        };
      }

      const path = pathNodes.map((nodeId) => {
        const attrs = graph.getNodeAttributes(nodeId);
        return { id: nodeId, label: attrs.label, name: attrs.name || attrs.id, criticality: attrs.criticality };
      });

      // Collect SG summaries along the path
      const sgSummary = [];
      if (include_sg_rules) {
        for (const node of path) {
          if (node.label === "SecurityGroup") {
            const attrs = graph.getNodeAttributes(node.id);
            const sgRules = [];
            graph.forEachOutNeighbor(node.id, (ruleId, ruleAttrs) => {
              if (ruleAttrs.label === "SecurityGroupRule") {
                sgRules.push({ id: ruleId, ...ruleAttrs });
              }
            });
            sgSummary.push({
              id: node.id,
              name: attrs.name,
              ingressCount: attrs.ingressCount || 0,
              egressCount: attrs.egressCount || 0,
              rules: sgRules,
            });
          }
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              source,
              target,
              path,
              hops: path.length - 1,
              reachable: true,
              sg_summary: include_sg_rules ? sgSummary : [],
              summary: `Path found: ${path.length} nodes, ${path.length - 1} hops. ` +
                `${sgSummary.length} security groups on path.`,
            }, null, 2),
          },
        ],
      };
    }
  );
}

function generateMitigation(label) {
  const mitigations = {
    SecurityGroup: "Review and tighten security group rules. Consider splitting into more granular groups.",
    Subnet: "Add a subnet in a different Availability Zone for redundancy.",
    Vpc: "Consider VPC peering or Transit Gateway for cross-region/account resilience.",
    EcsService: "Set desiredCount >= 2 and distribute across multiple AZs using subnets in different AZs.",
    RdsInstance: "Enable Multi-AZ deployment or create a read replica in a different AZ.",
    RdsCluster: "Ensure Aurora cluster has instances in at least 2 AZs.",
    Alb: "ALBs are already multi-AZ. Ensure subnets span at least 2 AZs.",
    LambdaFunction: "Lambda is inherently multi-AZ. Ensure VPC config uses subnets in multiple AZs.",
    EfsFilesystem: "Add mount targets in additional subnets/AZs.",
    ElastiCacheCluster: "Enable Multi-AZ replication group for ElastiCache Redis.",
    KmsKey: "Enable key rotation. Consider using AWS managed keys as fallback.",
    IamRole: "Ensure least-privilege policies. Review and audit attached policies.",
  };
  return mitigations[label] || "Review resource configuration and consider adding redundancy or failover mechanisms.";
}

module.exports = { CATEGORY, registerTools };
