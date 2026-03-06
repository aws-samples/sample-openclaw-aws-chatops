// mcp-graphmem/lib/graph-store.js — Singleton graph instance with EFS persistence
// CommonJS (Lesson #9). EFS path: /data/graphmem/graph.json (GRAPH_FILE env var).
//
// PHASE 2 HARDENING NOTE: This module shares the gateway's EFS access point.
// It MUST only write to the graphmem/ subdirectory. Do not write to any other
// path under /data/ as that could interfere with the gateway's state files.
// A dedicated EFS access point scoped to /openclaw-state/graphmem/ would
// provide stronger isolation — tracked as a Phase 2 hardening item.
"use strict";

const fs = require("fs");
const path = require("path");
const Graph = require("graphology");

const GRAPH_FILE = process.env.GRAPH_FILE || "/data/graphmem/graph.json";
const GRAPH_PREV_FILE = process.env.GRAPH_PREV_FILE ||
  (GRAPH_FILE.replace(".json", "") + ".prev.json");

// Singleton graph instance
const graph = new Graph({ type: "directed", multi: false, allowSelfLoops: false });

let lastCrawledAt = null;

function load() {
  try {
    if (!fs.existsSync(GRAPH_FILE)) {
      console.log("[graph-store] No graph file found at " + GRAPH_FILE + " — starting fresh.");
      return { loaded: false, nodeCount: 0, edgeCount: 0 };
    }
    const raw = fs.readFileSync(GRAPH_FILE, "utf8");
    const data = JSON.parse(raw);
    graph.import(data);
    // Restore lastCrawledAt from graph attributes if stored
    const attrs = graph.getAttributes();
    if (attrs.lastCrawledAt) {
      lastCrawledAt = attrs.lastCrawledAt;
    }
    const nodeCount = graph.order;
    const edgeCount = graph.size;
    console.log("[graph-store] Graph loaded: " + nodeCount + " nodes, " + edgeCount + " edges from " + GRAPH_FILE);
    return { loaded: true, nodeCount, edgeCount };
  } catch (err) {
    console.error("[graph-store] Failed to load graph:", err.message);
    return { loaded: false, nodeCount: 0, edgeCount: 0 };
  }
}

function savePrev() {
  // Called BEFORE save() to archive the current graph as "previous"
  try {
    if (fs.existsSync(GRAPH_FILE)) {
      fs.copyFileSync(GRAPH_FILE, GRAPH_PREV_FILE);
      console.log("[graph-store] Previous snapshot saved to " + GRAPH_PREV_FILE);
    }
  } catch (err) {
    console.warn("[graph-store] Failed to save prev snapshot:", err.message);
  }
}

function loadPrev() {
  // Returns a new Graph instance with the previous snapshot
  // Does NOT modify the live graph
  const prevGraph = new Graph({ type: "directed", multi: false, allowSelfLoops: false });
  try {
    if (!fs.existsSync(GRAPH_PREV_FILE)) {
      return { loaded: false, graph: prevGraph, nodeCount: 0, edgeCount: 0 };
    }
    const data = JSON.parse(fs.readFileSync(GRAPH_PREV_FILE, "utf8"));
    prevGraph.import(data);
    return { loaded: true, graph: prevGraph, nodeCount: prevGraph.order, edgeCount: prevGraph.size };
  } catch (err) {
    console.warn("[graph-store] Failed to load prev graph:", err.message);
    return { loaded: false, graph: prevGraph, nodeCount: 0, edgeCount: 0 };
  }
}

function save() {
  try {
    const dir = path.dirname(GRAPH_FILE);
    fs.mkdirSync(dir, { recursive: true });
    // Store lastCrawledAt as a graph attribute for persistence
    if (lastCrawledAt) {
      graph.setAttribute("lastCrawledAt", lastCrawledAt);
    }
    const data = graph.export();
    fs.writeFileSync(GRAPH_FILE, JSON.stringify(data));
    console.log("[graph-store] Graph saved: " + graph.order + " nodes, " + graph.size + " edges to " + GRAPH_FILE);
  } catch (err) {
    // Log and continue — graph is still in memory and usable
    console.error("[graph-store] Failed to save graph:", err.message);
  }
}

function clear() {
  graph.clear();
  lastCrawledAt = null;
  console.log("[graph-store] Graph cleared.");
}

function setLastCrawledAt(timestamp) {
  lastCrawledAt = timestamp;
}

function getStats() {
  let graphFileSizeBytes = 0;
  try {
    if (fs.existsSync(GRAPH_FILE)) {
      const stat = fs.statSync(GRAPH_FILE);
      graphFileSizeBytes = stat.size;
    }
  } catch (err) {
    // ignore
  }
  return {
    nodeCount: graph.order,
    edgeCount: graph.size,
    lastCrawledAt: lastCrawledAt,
    graphFileSizeBytes,
  };
}

// ── Criticality scoring ────────────────────────────────────────────────────────
// Condition #3 from Critic: redundancyBonus removed entirely.
// Nodes with 0 in-edges are LESS critical; SPOF detection is a dedicated tool.

const TYPE_WEIGHTS = {
  SecurityGroup: 20, Subnet: 20, Vpc: 20, RouteTable: 20,
  EcsService: 15, RdsInstance: 15, RdsCluster: 15, OpenSearchDomain: 15, EfsFilesystem: 15,
  Alb: 12, TargetGroup: 12, Listener: 12,
  LambdaFunction: 10, ElastiCacheCluster: 10,
  KmsKey: 8, IamRole: 8,
  S3Bucket: 6, DynamoDbTable: 6,
};

function computeCriticality(g) {
  g.forEachNode((nodeId, attrs) => {
    const inDeg = g.inDegree(nodeId);
    const label = attrs.label || "";
    const typeWeight = TYPE_WEIGHTS[label] || 3;
    const score = Math.min(100, inDeg * 15 + typeWeight);
    g.setNodeAttribute(nodeId, "criticality", score);
  });
  console.log("[graph-store] Criticality scores computed for " + g.order + " nodes");
}

// ── Stale node cleanup ─────────────────────────────────────────────────────────
// Marks nodes with crawledAt older than crawledAtTimestamp as state: stale.
// Requires crawledAt to be set on nodes during crawl (Condition #1).

function markStaleSince(crawledAt) {
  let staleCount = 0;
  graph.forEachNode((nodeId, attrs) => {
    if (attrs.crawledAt && attrs.crawledAt < crawledAt) {
      graph.setNodeAttribute(nodeId, "state", "stale");
      staleCount++;
    }
  });
  console.log("[graph-store] Marked " + staleCount + " nodes as stale");
}

module.exports = {
  graph,
  GRAPH_FILE,
  GRAPH_PREV_FILE,
  load,
  save,
  savePrev,
  loadPrev,
  clear,
  setLastCrawledAt,
  getStats,
  computeCriticality,
  markStaleSince,
};
